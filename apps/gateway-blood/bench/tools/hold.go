package main

import (
	"bytes"
	"encoding/json"
	"errors"
	"flag"
	"fmt"
	"math/rand/v2"
	"net"
	"os"
	"strconv"
	"strings"
	"sync"
	"sync/atomic"
	"time"
)

// Answers that take minutes. Each one is a row of units, which are tokens, images or blocks of a
// video. A unit begins with the time it was sent and ends with its number, so the client can tell how
// long it took to arrive as a whole, and that none is missing or damaged.

const (
	stampSize = 21
	indexSize = 8
	endSize   = 300
)

// A prompt says what to send: "[bench units=9 every=10000 size=2097152]", with the time in ms.
type plan struct {
	units int
	size  int
	every time.Duration
}

func planIn(text []byte) (plan, bool) {
	p := plan{}
	_, rest, ok := bytes.Cut(text, []byte("[bench units="))
	if !ok {
		return p, false
	}
	hint, _, _ := bytes.Cut(rest, []byte("]"))
	every := 0
	_, err := fmt.Sscanf(string(hint), "%d every=%d size=%d", &p.units, &every, &p.size)
	p.every = time.Duration(every) * time.Millisecond
	return p, err == nil && p.size >= stampSize+indexSize
}

// noise is what every unit is cut from: base64 letters, as in a picture nobody can compress.
var noise = sync.OnceValue(func() []byte {
	const letters = "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/"
	random := rand.New(rand.NewPCG(1, 2))
	out := make([]byte, 8<<20)
	for i := range out {
		out[i] = letters[random.IntN(len(letters))]
	}
	return out
})

func (p plan) unit(dst []byte, index int) []byte {
	dst = fmt.Appendf(dst, "T%019dT", time.Now().UnixNano())
	dst = append(dst, noise()[:p.size-stampSize-indexSize]...)
	return fmt.Appendf(dst, "%0*d", indexSize, index)
}

// holdChat streams tokens the way OpenAI does.
func (p plan) holdChat(conn net.Conn, received time.Time, withUsage bool) error {
	out := streamHead(nil)
	for i := range p.units {
		time.Sleep(time.Until(received.Add(time.Duration(i) * p.every)))
		out = contentChunk(out, " "+string(p.unit(nil, i)))
		if _, err := conn.Write(out); err != nil {
			return err
		}
		out = out[:0]
	}
	_, err := conn.Write(streamTail(out, p.units, withUsage))
	return err
}

const imageTokens = 1290

func geminiEvent(dst, part []byte, more string, tokens int) []byte {
	head := `data: {"candidates":[{"content":{"parts":[`
	tail := fmt.Sprintf(`],"role":"model"}%s,"index":0}],"usageMetadata":{"promptTokenCount":27,"candidatesTokenCount":%d,"totalTokenCount":%d,"promptTokensDetails":[{"modality":"TEXT","tokenCount":27}],"candidatesTokensDetails":[{"modality":"IMAGE","tokenCount":%d}]},"modelVersion":"gemini-bench","responseId":"bench0001"}`+"\r\n\r\n", more, tokens, tokens+27, tokens)
	dst = strconv.AppendInt(dst, int64(len(head)+len(part)+len(tail)), 16)
	dst = append(append(dst, "\r\n"...), head...)
	dst = append(append(dst, part...), tail...)
	return append(dst, "\r\n"...)
}

// holdImages streams pictures the way Gemini does: one event each, with the whole picture in it.
func (p plan) holdImages(conn net.Conn, received time.Time) error {
	out := []byte("HTTP/1.1 200 OK\r\ncontent-type: text/event-stream\r\nTransfer-Encoding: chunked\r\n\r\n")
	var part []byte
	for i := range p.units {
		time.Sleep(time.Until(received.Add(time.Duration(i) * p.every)))
		part = append(part[:0], `{"inlineData":{"mimeType":"image/png","data":"`...)
		part = append(p.unit(part, i), `"}}`...)
		out = geminiEvent(out, part, "", imageTokens*(i+1))
		if _, err := conn.Write(out); err != nil {
			return err
		}
		out = out[:0]
	}
	out = geminiEvent(out, []byte(`{"text":""}`), `,"finishReason":"STOP"`, imageTokens*p.units)
	_, err := conn.Write(append(out, "0\r\n\r\n"...))
	return err
}

// holdVideo sends a file no faster than its provider would.
func (p plan) holdVideo(conn net.Conn, received time.Time) error {
	out := fmt.Appendf(nil, "HTTP/1.1 200 OK\r\ncontent-type: video/mp4\r\nAccept-Ranges: bytes\r\nContent-Length: %d\r\n\r\n", p.units*p.size)
	for i := range p.units {
		time.Sleep(time.Until(received.Add(time.Duration(i) * p.every)))
		out = p.unit(out, i)
		if _, err := conn.Write(out); err != nil {
			return err
		}
		out = out[:0]
	}
	return nil
}

// arrival is when a unit was sent, and how long it took until all of it was there.
type arrival struct {
	sent  int64
	delay float64
}

// scanner finds the units in a body that comes in pieces of any size.
type scanner struct {
	before   []byte
	size     int
	pending  []byte
	left     int
	sent     int64
	index    []byte
	end      []byte
	bytes    int64
	arrivals []arrival
	err      error
}

func (s *scanner) feed(part []byte, at time.Time) {
	s.bytes += int64(len(part))
	s.end = append(s.end, part[max(0, len(part)-endSize):]...)
	s.end = append(s.end[:0], s.end[max(0, len(s.end)-endSize):]...)
	for len(part) > 0 && s.err == nil {
		if s.left > 0 {
			taken := min(s.left, len(part))
			if from := s.left - indexSize; from < taken {
				s.index = append(s.index, part[max(0, from):taken]...)
			}
			s.left -= taken
			part = part[taken:]
			if s.left == 0 {
				s.finish(at)
			}
			continue
		}
		s.pending = append(s.pending, part...)
		start := bytes.Index(s.pending, s.before)
		if start < 0 {
			s.pending = append(s.pending[:0], s.pending[max(0, len(s.pending)-len(s.before)+1):]...)
			return
		}
		start += len(s.before)
		if len(s.pending) < start+stampSize {
			return
		}
		stamp := s.pending[start : start+stampSize]
		sent, err := strconv.ParseInt(string(stamp[1:stampSize-1]), 10, 64)
		if stamp[0] != 'T' || stamp[stampSize-1] != 'T' || err != nil {
			s.err = fmt.Errorf("unit %d begins with %q", len(s.arrivals), stamp)
			return
		}
		part = bytes.Clone(s.pending[start:])
		s.pending = s.pending[:0]
		s.sent, s.left = sent, s.size
	}
}

func (s *scanner) finish(at time.Time) {
	if want := fmt.Sprintf("%0*d", indexSize, len(s.arrivals)); string(s.index) != want {
		s.err = fmt.Errorf("unit %d ends with %q", len(s.arrivals), s.index)
	}
	s.index = s.index[:0]
	s.arrivals = append(s.arrivals, arrival{s.sent, float64(at.UnixNano()-s.sent) / 1e6})
}

type holder struct {
	worker
	scan scanner
	ms   float64
	err  error
}

func (h *holder) run(raw []byte, units int, done string, opened func()) {
	if h.err = h.dial(); h.err != nil {
		return
	}
	defer h.conn.Close()
	started := time.Now()
	h.sink = func(part []byte) {
		h.scan.feed(part, h.conn.last)
		if len(h.scan.arrivals) > 0 {
			opened()
		}
	}
	_ = h.conn.SetDeadline(started.Add(h.opts.timeout))
	if _, h.err = h.conn.Write(raw); h.err != nil {
		return
	}
	status, err := h.readResponse()
	h.ms = ms(h.conn.last.Sub(started))
	switch {
	case err != nil:
		h.err = err
	case status != 200:
		h.err = fmt.Errorf("HTTP %d: %s", status, h.scan.end)
	case h.scan.err != nil:
		h.err = h.scan.err
	case len(h.scan.arrivals) != units:
		h.err = fmt.Errorf("%d of %d units arrived, then %q", len(h.scan.arrivals), units, h.scan.end)
	case !bytes.Contains(h.scan.end, []byte(done)):
		h.err = fmt.Errorf("the body ends with %q", h.scan.end)
	}
}

// runHold keeps many answers open at once. When all of them are, and until the first one ends, one more
// client asks small questions: how long it waits is what the others cost everybody else.
func runHold(args []string) {
	flags := flag.NewFlagSet("hold", flag.ExitOnError)
	addr := flags.String("addr", "127.0.0.1:14001", "host:port")
	first := flags.Int("first", 0, "the first tenant")
	conns := flags.Int("c", 100, "answers open at once")
	ramp := flags.Duration("ramp", 5*time.Second, "time over which they are opened")
	method := flags.String("method", "POST", "method of the request")
	path := flags.String("path", "/v1/chat/completions", "{n} is the number of the tenant")
	payload := flags.String("body", "", "request body")
	units := flags.Int("units", 1, "units in one answer")
	size := flags.Int("size", stampSize+indexSize, "bytes of a unit")
	before := flags.String("before", "", "what precedes every unit in the body")
	done := flags.String("done", "", "what the end of the body contains")
	timeout := flags.Duration("timeout", 5*time.Minute, "for one answer")
	question := flags.String("question", "", "body of the small question, or nothing")
	every := flags.Duration("every", 100*time.Millisecond, "time between two questions")
	tokensFile := flags.String("keys", "", "file with one API key per line")
	_ = flags.Parse(args)
	raw, err := os.ReadFile(*tokensFile)
	if err != nil {
		fail(err)
	}
	keys := strings.Fields(string(raw))
	if len(keys) <= *first+*conns {
		fail(errors.New("one key for each answer and one for the questions are needed"))
	}
	keys = keys[*first:]
	compose := func(method, path, key, body string) []byte {
		return fmt.Appendf(nil, "%s %s HTTP/1.1\r\nHost: %s\r\nUser-Agent: llmgateway-bench/1\r\nAccept: */*\r\nContent-Type: application/json\r\nAuthorization: Bearer %s\r\nX-Forwarded-For: 203.0.113.7\r\nContent-Length: %d\r\n\r\n%s", method, path, *addr, key, len(body), body)
	}

	cpuBefore := cpuMs()
	start := time.Now()
	holders := make([]*holder, *conns)
	var holding, asking sync.WaitGroup
	var openedCount atomic.Int64
	allOpen, firstEnd := make(chan struct{}), make(chan struct{})
	var steadyFrom, steadyTo time.Time
	var ended sync.Once
	for i := range holders {
		h := &holder{worker: worker{opts: &options{addr: *addr, timeout: *timeout}}, scan: scanner{before: []byte(*before), size: *size}}
		holders[i] = h
		holding.Add(1)
		go func() {
			defer holding.Done()
			time.Sleep(time.Until(start.Add(*ramp * time.Duration(i) / time.Duration(*conns))))
			raw := compose(*method, strings.ReplaceAll(*path, "{n}", fmt.Sprintf("%05d", *first+i)), keys[i], *payload)
			h.run(raw, *units, *done, sync.OnceFunc(func() {
				if openedCount.Add(1) == int64(*conns) {
					steadyFrom = time.Now()
					close(allOpen)
				}
			}))
			ended.Do(func() {
				steadyTo = time.Now()
				close(firstEnd)
			})
		}()
	}
	asker := &worker{opts: &options{addr: *addr, timeout: *timeout, expect: responseSentence}}
	if *question != "" {
		asking.Add(1)
		go func() {
			defer asking.Done()
			select {
			case <-allOpen:
			case <-firstEnd:
				return
			}
			if err := asker.dial(); err != nil {
				fail(err)
			}
			defer func() { asker.conn.Close() }()
			raw := compose("POST", "/v1/chat/completions", keys[*conns], *question)
			for next := time.Now(); ; next = next.Add(*every) {
				select {
				case <-firstEnd:
					return
				case <-time.After(time.Until(next)):
				}
				if now := time.Now(); now.Sub(next) > *every {
					next = now
				}
				if !asker.request(raw, time.Now(), start) {
					return
				}
			}
		}()
	}
	holding.Wait()
	asking.Wait()

	failed, failures := asker.failed, append([]string{}, asker.failures...)
	var delays, durations, waits []float64
	var total, received int64
	for _, h := range holders {
		if h.err != nil {
			failed++
			if len(failures) < 5 {
				failures = append(failures, h.err.Error())
			}
		}
		for _, a := range h.scan.arrivals {
			if a.sent >= steadyFrom.UnixNano() && a.sent < steadyTo.UnixNano() {
				delays = append(delays, a.delay)
			}
		}
		total += int64(len(h.scan.arrivals))
		received += h.scan.bytes
		durations = append(durations, h.ms)
	}
	for _, s := range asker.samples {
		waits = append(waits, s.latency)
	}
	_ = json.NewEncoder(os.Stdout).Encode(map[string]any{
		"answers":        *conns,
		"questions":      asker.sent,
		"failed":         failed,
		"failures":       failures,
		"units":          total,
		"mb":             float64(received) / 1e6,
		"elapsed_s":      time.Since(start).Seconds(),
		"steady_from_ms": steadyFrom.UnixMilli(),
		"steady_to_ms":   steadyTo.UnixMilli(),
		"delay":          distribute(delays),
		"question":       distribute(waits),
		"answer":         distribute(durations),
		"client_cpu_ms":  cpuMs() - cpuBefore,
	})
}
