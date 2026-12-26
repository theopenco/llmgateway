package main

import (
	"bufio"
	"bytes"
	"fmt"
	"io"
	"log"
	"math"
	"net"
	"os"
	"strconv"
	"strings"
	"sync"
	"sync/atomic"
	"time"
)

// Mock OpenAI-compatible provider. Response shapes are those of the OpenAI chat completions API.
//
// Behaviour comes from the environment (UPSTREAM_TOKENS, UPSTREAM_INTERVAL_MS, UPSTREAM_TTFT_MS)
// and any prompt can override it with a hint such as
//
//	[bench tokens=100 interval=20 ttft=200]
//
// interval=0 sends every token in one write; interval>0 paces them on an absolute schedule and
// stamps each token with the wall-clock time it was sent, so the client can tell the gateway's
// delay apart from this process's own timer jitter.

const chunkHead = `data: {"id":"chatcmpl-bench0001","created":1766500000,"model":"gpt-4o-mini-2024-07-18","service_tier":"default","system_fingerprint":"fp_bench","object":"chat.completion.chunk","choices":`

const responseSentence = "The quick brown fox jumps over the lazy dog while the gateway counts every single token"

type behaviour struct {
	tokens   int
	interval time.Duration
	ttft     time.Duration
}

func envInt(name string, fallback int) int {
	if value, err := strconv.Atoi(os.Getenv(name)); err == nil && value >= 0 {
		return value
	}
	return fallback
}

func (b *behaviour) applyHint(body []byte) {
	start := bytes.Index(body, []byte("[bench "))
	if start < 0 {
		return
	}
	rest := body[start+len("[bench "):]
	end := bytes.IndexByte(rest, ']')
	if end < 0 {
		return
	}
	for _, field := range strings.Fields(string(rest[:end])) {
		key, raw, _ := strings.Cut(field, "=")
		value, err := strconv.Atoi(raw)
		if err != nil || value < 0 {
			continue
		}
		switch key {
		case "tokens":
			b.tokens = value
		case "interval":
			b.interval = time.Duration(value) * time.Millisecond
		case "ttft":
			b.ttft = time.Duration(value) * time.Millisecond
		}
	}
}

func usage(tokens int) string {
	return fmt.Sprintf(`{"prompt_tokens":27,"completion_tokens":%d,"total_tokens":%d,"prompt_tokens_details":{"cached_tokens":0,"audio_tokens":0},"completion_tokens_details":{"reasoning_tokens":0,"audio_tokens":0,"accepted_prediction_tokens":0,"rejected_prediction_tokens":0}}`, tokens, tokens+27)
}

func httpChunk(dst []byte, payload string) []byte {
	dst = strconv.AppendInt(dst, int64(len(payload)), 16)
	dst = append(dst, "\r\n"...)
	dst = append(dst, payload...)
	return append(dst, "\r\n"...)
}

func contentChunk(dst []byte, content string) []byte {
	return httpChunk(dst, chunkHead+`[{"index":0,"delta":{"content":"`+content+`"},"logprobs":null,"finish_reason":null}]}`+"\n\n")
}

func streamHead(dst []byte) []byte {
	dst = append(dst, "HTTP/1.1 200 OK\r\ncontent-type: text/event-stream; charset=utf-8\r\nConnection: keep-alive\r\nKeep-Alive: timeout=620\r\nTransfer-Encoding: chunked\r\n\r\n"...)
	return httpChunk(dst, chunkHead+`[{"index":0,"delta":{"role":"assistant","content":"","refusal":null},"logprobs":null,"finish_reason":null}]}`+"\n\n")
}

func streamTail(dst []byte, tokens int, withUsage bool) []byte {
	dst = httpChunk(dst, chunkHead+`[{"index":0,"delta":{},"logprobs":null,"finish_reason":"stop"}]}`+"\n\n")
	if withUsage {
		dst = httpChunk(dst, chunkHead+`[],"usage":`+usage(tokens)+"}\n\n")
	}
	dst = httpChunk(dst, "data: [DONE]\n\n")
	return append(dst, "0\r\n\r\n"...)
}

func jsonResponse() []byte {
	body := `{"id":"chatcmpl-bench0001","created":1766500000,"model":"gpt-4o-mini-2024-07-18","service_tier":"default","system_fingerprint":"fp_bench","object":"chat.completion","choices":[{"index":0,"message":{"role":"assistant","content":"` + responseSentence + `","refusal":null,"annotations":[]},"logprobs":null,"finish_reason":"stop"}],"usage":` + usage(16) + `}`
	head := "HTTP/1.1 200 OK\r\ncontent-type: application/json\r\nConnection: keep-alive\r\nKeep-Alive: timeout=620\r\nTransfer-Encoding: chunked\r\n\r\n"
	return append(httpChunk([]byte(head), body), "0\r\n\r\n"...)
}

// embeddingResponse is one vector as large as those of text-embedding-3-small.
func embeddingResponse() []byte {
	vector := make([]string, 1536)
	for i := range vector {
		vector[i] = strconv.FormatFloat(math.Sin(float64(i+1))/40, 'f', 9, 64)
	}
	body := `{"object":"list","data":[{"object":"embedding","index":0,"embedding":[` + strings.Join(vector, ",") + `]}],"model":"text-embedding-3-small","usage":{"prompt_tokens":6,"total_tokens":6}}`
	return fmt.Appendf(nil, "HTTP/1.1 200 OK\r\ncontent-type: application/json\r\nConnection: keep-alive\r\nKeep-Alive: timeout=620\r\nContent-Length: %d\r\n\r\n%s", len(body), body)
}

type provider struct {
	base       behaviour
	json       []byte
	embeddings []byte
	burst      sync.Map
	served     atomic.Int64
}

type burstKey struct {
	tokens    int
	withUsage bool
}

// burstResponse is a whole unpaced stream: one HTTP chunk per event, like Node's res.write.
func (p *provider) burstResponse(key burstKey) []byte {
	if cached, ok := p.burst.Load(key); ok {
		return cached.([]byte)
	}
	out := streamHead(nil)
	for i := range key.tokens {
		out = contentChunk(out, fmt.Sprintf(" w%03d", i))
	}
	out = streamTail(out, key.tokens, key.withUsage)
	p.burst.Store(key, out)
	return out
}

func readBody(reader *bufio.Reader, length int, chunked bool, buf []byte) ([]byte, error) {
	buf = buf[:0]
	if !chunked {
		if cap(buf) < length {
			buf = make([]byte, 0, length)
		}
		buf = buf[:length]
		_, err := io.ReadFull(reader, buf)
		return buf, err
	}
	for {
		line, err := reader.ReadSlice('\n')
		if err != nil {
			return buf, err
		}
		size, err := strconv.ParseInt(strings.TrimSpace(string(line)), 16, 32)
		if err != nil {
			return buf, err
		}
		start := len(buf)
		buf = append(buf, make([]byte, size+2)...)
		if _, err := io.ReadFull(reader, buf[start:]); err != nil {
			return buf, err
		}
		buf = buf[:start+int(size)]
		if size == 0 {
			return buf, nil
		}
	}
}

func headerValue(line []byte, name string) ([]byte, bool) {
	if len(line) > len(name) && line[len(name)] == ':' && bytes.EqualFold(line[:len(name)], []byte(name)) {
		return bytes.TrimSpace(line[len(name)+1:]), true
	}
	return nil, false
}

func (p *provider) serve(conn net.Conn) {
	defer conn.Close()
	reader := bufio.NewReaderSize(conn, 16<<10)
	var body, out []byte
	for {
		requestLine, err := reader.ReadSlice('\n')
		if err != nil {
			return
		}
		received := time.Now()
		isStats := bytes.HasPrefix(requestLine, []byte("GET /__stats"))
		isChat := bytes.HasPrefix(requestLine, []byte("POST /v1/chat/completions "))
		isImages := bytes.HasPrefix(requestLine, []byte("POST /v1beta/models/")) && bytes.Contains(requestLine, []byte(":streamGenerateContent"))
		videoPlan, isVideo := videoIn(requestLine)
		length, chunked := 0, false
		for {
			line, err := reader.ReadSlice('\n')
			if err != nil {
				return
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
		if body, err = readBody(reader, length, chunked, body); err != nil {
			return
		}
		if held, ok := planIn(body); isVideo || ok && (isChat || isImages) {
			p.served.Add(1)
			switch {
			case isVideo:
				err = videoPlan.holdVideo(conn, received)
			case isImages:
				err = held.holdImages(conn, received)
			default:
				err = held.holdChat(conn, received, bytes.Contains(body, []byte(`"include_usage":true`)))
			}
			if err != nil {
				return
			}
			continue
		}
		if bytes.HasPrefix(requestLine, []byte("POST /v1/embeddings ")) {
			p.served.Add(1)
			if _, err := conn.Write(p.embeddings); err != nil {
				return
			}
			continue
		}
		if !isChat {
			reply := `{"ok":true}`
			status := "404 Not Found"
			if isStats {
				reply = fmt.Sprintf(`{"served":%d}`, p.served.Load())
				status = "200 OK"
			}
			if _, err := fmt.Fprintf(conn, "HTTP/1.1 %s\r\ncontent-type: application/json\r\nContent-Length: %d\r\n\r\n%s", status, len(reply), reply); err != nil {
				return
			}
			continue
		}
		p.served.Add(1)
		mode := p.base
		mode.applyHint(body)
		if !bytes.Contains(body, []byte(`"stream":true`)) {
			if mode.ttft > 0 {
				time.Sleep(mode.ttft)
			}
			if _, err := conn.Write(p.json); err != nil {
				return
			}
			continue
		}
		withUsage := bytes.Contains(body, []byte(`"include_usage":true`))
		if mode.interval == 0 {
			if mode.ttft > 0 {
				time.Sleep(mode.ttft)
			}
			if _, err := conn.Write(p.burstResponse(burstKey{mode.tokens, withUsage})); err != nil {
				return
			}
			continue
		}
		start := received.Add(mode.ttft)
		out = streamHead(out[:0])
		for i := range mode.tokens {
			time.Sleep(time.Until(start.Add(time.Duration(i) * mode.interval)))
			out = contentChunk(out, fmt.Sprintf(" t%03d|%d|%d", i, received.UnixNano(), time.Now().UnixNano()))
			if _, err := conn.Write(out); err != nil {
				return
			}
			out = out[:0]
		}
		if _, err := conn.Write(streamTail(out, mode.tokens, withUsage)); err != nil {
			return
		}
	}
}

// videoIn reads the plan from the name of the video: "GET /v1/videos/bench-<units>-<every>-<size>/content".
func videoIn(requestLine []byte) (plan, bool) {
	rest, ok := bytes.CutPrefix(requestLine, []byte("GET /v1/videos/bench-"))
	if !ok {
		return plan{}, false
	}
	p, every := plan{}, 0
	_, err := fmt.Sscanf(string(rest), "%d-%d-%d/content", &p.units, &every, &p.size)
	p.every = time.Duration(every) * time.Millisecond
	return p, err == nil
}

func runUpstream() {
	noise()
	p := &provider{
		base: behaviour{
			tokens:   envInt("UPSTREAM_TOKENS", 16),
			interval: time.Duration(envInt("UPSTREAM_INTERVAL_MS", 0)) * time.Millisecond,
			ttft:     time.Duration(envInt("UPSTREAM_TTFT_MS", 0)) * time.Millisecond,
		},
		json:       jsonResponse(),
		embeddings: embeddingResponse(),
	}
	listener, err := net.Listen("tcp", fmt.Sprintf("127.0.0.1:%d", envInt("UPSTREAM_PORT", 14999)))
	if err != nil {
		log.Fatal(err)
	}
	fmt.Printf("bench upstream on %s\n", listener.Addr())
	for {
		conn, err := listener.Accept()
		if err != nil {
			log.Fatal(err)
		}
		go p.serve(conn)
	}
}
