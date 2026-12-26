package main

import (
	"bufio"
	"bytes"
	"encoding/json"
	"errors"
	"flag"
	"fmt"
	"math"
	"net"
	"os"
	"slices"
	"strconv"
	"strings"
	"sync"
	"sync/atomic"
	"syscall"
	"time"
)

// The load generator. Unlike wrk and oha it gives every request its own tenant key, checks every
// body, lets in-flight requests finish at the deadline (so the gateway's log rows can be counted
// exactly), and times individual stream tokens.

type options struct {
	addr      string
	conns     int
	requests  int64
	duration  time.Duration
	rate      float64
	stagger   time.Duration
	discard   time.Duration
	path      string
	stream    bool
	paced     bool
	tokens    int
	expect    string
	finish    string
	timeout   time.Duration
	tenantOff int64
}

// stampedConn remembers when the last read returned. Everything parsed out of one read arrived
// together, so it shares that time.
type stampedConn struct {
	net.Conn
	last time.Time
}

func (c *stampedConn) Read(p []byte) (int, error) {
	n, err := c.Conn.Read(p)
	c.last = time.Now()
	return n, err
}

type sample struct {
	latency float64
	ttft    float64
}

type worker struct {
	opts      *options
	conn      *stampedConn
	reader    *bufio.Reader
	line      []byte
	body      []byte
	samples   []sample
	addedTTFT []float64
	delays    []float64
	addedGaps []float64
	sent      int64
	failed    int64
	failures  []string
	late      int64

	// State of the stream being read.
	sentAt    time.Time
	firstAt   time.Time
	nextToken int
	lastRecv  int64
	lastSent  int64
	stopped   bool
	done      bool
	streamErr error
	measured  bool

	// Takes the body instead of onBody, for answers that are not chats.
	sink func([]byte)
}

func (w *worker) dial() error {
	conn, err := net.DialTimeout("tcp", w.opts.addr, 5*time.Second)
	if err != nil {
		return err
	}
	w.conn = &stampedConn{Conn: conn}
	w.reader = bufio.NewReaderSize(w.conn, 64<<10)
	return nil
}

func (w *worker) onEvent(line []byte) {
	payload, ok := bytes.CutPrefix(line, []byte("data: "))
	if !ok || w.streamErr != nil {
		return
	}
	if bytes.Equal(payload, []byte("[DONE]")) {
		w.done = true
		return
	}
	if bytes.Contains(payload, []byte(`"finish_reason":"stop"`)) {
		w.stopped = true
	}
	_, rest, ok := bytes.Cut(payload, []byte(`"content":"`))
	if !ok {
		return
	}
	content, _, ok := bytes.Cut(rest, []byte(`"`))
	if !ok || len(content) == 0 {
		return
	}
	if w.nextToken == 0 {
		w.firstAt = w.conn.last
	}
	if !w.opts.paced {
		if string(content) != fmt.Sprintf(" w%03d", w.nextToken) {
			w.streamErr = fmt.Errorf("token %d is %q", w.nextToken, content)
		}
		w.nextToken++
		return
	}
	parts := strings.Split(string(content), "|")
	if len(parts) != 3 || parts[0] != fmt.Sprintf(" t%03d", w.nextToken) {
		w.streamErr = fmt.Errorf("token %d is %q", w.nextToken, content)
		return
	}
	upstreamGot, _ := strconv.ParseInt(parts[1], 10, 64)
	sent, _ := strconv.ParseInt(parts[2], 10, 64)
	recv := w.conn.last.UnixNano()
	if w.measured {
		w.delays = append(w.delays, float64(recv-sent)/1e6)
		if w.nextToken == 0 {
			// Client-side time to first token minus the time the provider itself took.
			w.addedTTFT = append(w.addedTTFT, float64((recv-w.sentAt.UnixNano())-(sent-upstreamGot))/1e6)
		} else {
			w.addedGaps = append(w.addedGaps, float64((recv-w.lastRecv)-(sent-w.lastSent))/1e6)
		}
	}
	w.lastRecv, w.lastSent = recv, sent
	w.nextToken++
}

func (w *worker) onBody(part []byte) {
	if w.sink != nil {
		w.sink(part)
		return
	}
	if !w.opts.stream {
		w.body = append(w.body, part...)
		return
	}
	for len(part) > 0 {
		end := bytes.IndexByte(part, '\n')
		if end < 0 {
			w.line = append(w.line, part...)
			return
		}
		if len(w.line) > 0 {
			w.line = append(w.line, part[:end]...)
			w.onEvent(w.line)
			w.line = w.line[:0]
		} else {
			w.onEvent(part[:end])
		}
		part = part[end+1:]
	}
}

func (w *worker) consume(remaining int) error {
	for remaining > 0 {
		if _, err := w.reader.Peek(1); err != nil {
			return err
		}
		part, _ := w.reader.Peek(min(remaining, w.reader.Buffered()))
		w.onBody(part)
		remaining -= len(part)
		if _, err := w.reader.Discard(len(part)); err != nil {
			return err
		}
	}
	return nil
}

func (w *worker) readResponse() (status int, err error) {
	line, err := w.reader.ReadSlice('\n')
	if err != nil {
		return 0, err
	}
	if len(line) < 12 {
		return 0, fmt.Errorf("bad status line %q", line)
	}
	if status, err = strconv.Atoi(string(line[9:12])); err != nil {
		return 0, err
	}
	length, chunked := 0, false
	for {
		line, err := w.reader.ReadSlice('\n')
		if err != nil {
			return status, err
		}
		if len(line) <= 2 {
			break
		}
		if value, ok := headerValue(line, "content-length"); ok {
			length, _ = strconv.Atoi(string(value))
		} else if value, ok := headerValue(line, "transfer-encoding"); ok {
			chunked = bytes.EqualFold(value, []byte("chunked"))
		}
	}
	if !chunked {
		return status, w.consume(length)
	}
	for {
		line, err := w.reader.ReadSlice('\n')
		if err != nil {
			return status, err
		}
		size, err := strconv.ParseInt(strings.TrimSpace(string(line)), 16, 32)
		if err != nil {
			return status, err
		}
		if err := w.consume(int(size)); err != nil {
			return status, err
		}
		if _, err := w.reader.Discard(2); err != nil {
			return status, err
		}
		if size == 0 {
			return status, nil
		}
	}
}

func (w *worker) verify(status int) error {
	if status != 200 {
		return fmt.Errorf("HTTP %d: %.300s", status, append(w.body, w.line...))
	}
	if !w.opts.stream {
		if !bytes.Contains(w.body, []byte(w.opts.expect)) || !bytes.Contains(w.body, []byte(w.opts.finish)) || !json.Valid(w.body) {
			return fmt.Errorf("wrong body: %.300s", w.body)
		}
		return nil
	}
	if w.streamErr != nil {
		return w.streamErr
	}
	if w.nextToken != w.opts.tokens || !w.stopped || !w.done {
		return fmt.Errorf("stream ended after %d of %d tokens (finish_reason %t, DONE %t)", w.nextToken, w.opts.tokens, w.stopped, w.done)
	}
	return nil
}

// request reports false when the server is gone and the worker has to give up.
func (w *worker) request(raw []byte, scheduled, start time.Time) bool {
	w.body, w.line = w.body[:0], w.line[:0]
	w.nextToken, w.stopped, w.done, w.streamErr = 0, false, false, nil
	w.sentAt = time.Now()
	w.measured = w.sentAt.Sub(start) >= w.opts.discard
	w.sent++
	_ = w.conn.SetDeadline(w.sentAt.Add(w.opts.timeout))
	_, err := w.conn.Write(raw)
	status := 0
	if err == nil {
		status, err = w.readResponse()
	}
	finished := w.conn.last
	broken := err != nil
	if err == nil {
		err = w.verify(status)
	}
	if err != nil {
		w.failed++
		if len(w.failures) < 3 {
			w.failures = append(w.failures, err.Error())
		}
		if broken {
			w.conn.Close()
			if err := w.dial(); err != nil {
				w.failures = append(w.failures, err.Error())
				return false
			}
		}
		return true
	}
	if w.measured {
		result := sample{latency: ms(finished.Sub(scheduled))}
		if w.opts.stream {
			result.ttft = ms(w.firstAt.Sub(scheduled))
		}
		w.samples = append(w.samples, result)
	}
	return true
}

func ms(d time.Duration) float64 { return float64(d) / 1e6 }

type distribution struct {
	Count int     `json:"n"`
	Mean  float64 `json:"mean_ms"`
	P50   float64 `json:"p50_ms"`
	P95   float64 `json:"p95_ms"`
	P99   float64 `json:"p99_ms"`
	Max   float64 `json:"max_ms"`
}

func distribute(values []float64) *distribution {
	if len(values) == 0 {
		return nil
	}
	slices.Sort(values)
	at := func(q float64) float64 {
		return values[max(0, int(math.Ceil(q*float64(len(values))))-1)]
	}
	sum := 0.0
	for _, v := range values {
		sum += v
	}
	return &distribution{len(values), sum / float64(len(values)), at(0.5), at(0.95), at(0.99), values[len(values)-1]}
}

func fail(err error) {
	fmt.Fprintln(os.Stderr, "benchtool load:", err)
	os.Exit(1)
}

func cpuMs() float64 {
	var usage syscall.Rusage
	if err := syscall.Getrusage(syscall.RUSAGE_SELF, &usage); err != nil {
		return 0
	}
	return float64(usage.Utime.Nano()+usage.Stime.Nano()) / 1e6
}

func runLoad(args []string) {
	opts := &options{}
	flags := flag.NewFlagSet("load", flag.ExitOnError)
	flags.StringVar(&opts.addr, "addr", "127.0.0.1:14001", "host:port")
	flags.StringVar(&opts.path, "path", "/v1/chat/completions", "endpoint")
	flags.IntVar(&opts.conns, "c", 1, "connections")
	flags.Int64Var(&opts.requests, "n", 0, "stop after this many requests (0: use -d)")
	flags.DurationVar(&opts.duration, "d", time.Second, "duration")
	flags.Float64Var(&opts.rate, "rate", 0, "open loop: requests per second (0: closed loop)")
	flags.DurationVar(&opts.stagger, "stagger", 0, "spread connection starts over this long")
	flags.DurationVar(&opts.discard, "discard", 0, "leave requests started this early out of the latencies")
	flags.BoolVar(&opts.stream, "stream", false, "streaming request")
	flags.BoolVar(&opts.paced, "paced", false, "tokens carry provider timestamps")
	flags.IntVar(&opts.tokens, "tokens", 0, "tokens expected in a stream")
	flags.StringVar(&opts.expect, "expect", responseSentence, "text a JSON body must contain")
	flags.StringVar(&opts.finish, "finish", `"finish_reason":"stop"`, "what else it must contain")
	flags.DurationVar(&opts.timeout, "timeout", 30*time.Second, "per request")
	flags.Int64Var(&opts.tenantOff, "tenant-offset", 0, "first tenant index")
	tokensFile := flags.String("keys", "", "file with one API key per line")
	tenants := flags.Int("tenants", 0, "use only the first N keys")
	payload := flags.String("body", "", "request body")
	_ = flags.Parse(args)

	raw, err := os.ReadFile(*tokensFile)
	if err != nil {
		fail(err)
	}
	keys := strings.Fields(string(raw))
	if *tenants > 0 {
		if *tenants > len(keys) {
			fail(fmt.Errorf("%d tenants asked, %d seeded", *tenants, len(keys)))
		}
		keys = keys[:*tenants]
	}
	if len(keys) == 0 {
		fail(errors.New("no API keys"))
	}
	requests := make([][]byte, len(keys))
	for i, key := range keys {
		requests[i] = fmt.Appendf(nil, "POST %s HTTP/1.1\r\nHost: %s\r\nUser-Agent: llmgateway-bench/1\r\nAccept: */*\r\nContent-Type: application/json\r\nAuthorization: Bearer %s\r\nX-Forwarded-For: 203.0.113.7\r\nContent-Length: %d\r\n\r\n%s", opts.path, opts.addr, key, len(*payload), *payload)
	}

	workers := make([]*worker, opts.conns)
	for i := range workers {
		workers[i] = &worker{opts: opts}
		// One at a time: macOS caps the accept backlog at 128, a burst would be dropped.
		if err := workers[i].dial(); err != nil {
			fail(err)
		}
	}

	var ticket atomic.Int64
	var group sync.WaitGroup
	cpuBefore := cpuMs()
	start := time.Now().Add(20 * time.Millisecond)
	windowEnd := start.Add(opts.duration)
	for i, w := range workers {
		group.Add(1)
		go func() {
			defer group.Done()
			offset := time.Duration(0)
			if opts.stagger > 0 {
				offset = opts.stagger * time.Duration(i) / time.Duration(len(workers))
			}
			time.Sleep(time.Until(start.Add(offset)))
			for {
				if opts.rate == 0 && opts.requests == 0 && !time.Now().Before(windowEnd) {
					return
				}
				index := ticket.Add(1) - 1
				if opts.requests > 0 && index >= opts.requests {
					return
				}
				scheduled := time.Time{}
				if opts.rate > 0 {
					scheduled = start.Add(time.Duration(float64(index) / opts.rate * 1e9))
					if opts.requests == 0 && !scheduled.Before(windowEnd) {
						return
					}
					if wait := time.Until(scheduled); wait > 0 {
						time.Sleep(wait)
					} else if wait < -5*time.Millisecond {
						w.late++
					}
				} else {
					scheduled = time.Now()
				}
				if !w.request(requests[(index+opts.tenantOff)%int64(len(requests))], scheduled, start) {
					return
				}
			}
		}()
	}
	group.Wait()
	elapsed := time.Since(start)
	cpu := cpuMs() - cpuBefore

	var latencies, ttfts, addedTTFT, delays, addedGaps []float64
	var sent, failed, late int64
	failures := []string{}
	for _, w := range workers {
		w.conn.Close()
		for _, s := range w.samples {
			latencies = append(latencies, s.latency)
			if opts.stream {
				ttfts = append(ttfts, s.ttft)
			}
		}
		addedTTFT = append(addedTTFT, w.addedTTFT...)
		delays = append(delays, w.delays...)
		addedGaps = append(addedGaps, w.addedGaps...)
		sent += w.sent
		failed += w.failed
		late += w.late
		if len(failures) < 5 {
			failures = append(failures, w.failures...)
		}
	}
	_ = json.NewEncoder(os.Stdout).Encode(map[string]any{
		"requests":  sent,
		"failed":    failed,
		"failures":  failures,
		"late":      late,
		"elapsed_s": elapsed.Seconds(),
		// Until the last answer: a cut at the deadline would count whole waves of connections or none.
		"rps":           float64(sent-failed) / elapsed.Seconds(),
		"latency":       distribute(latencies),
		"ttft":          distribute(ttfts),
		"added_ttft":    distribute(addedTTFT),
		"token_delay":   distribute(delays),
		"added_gap":     distribute(addedGaps),
		"client_cpu_ms": cpu,
	})
}
