// A reference implementation of the operations contract, using only Go's
// standard library. Adapt the shape, don't copy the placeholder checks.
// Run: OPS_PUBLIC_KEYS=<key>[,<key>] OPS_BASE_URL=http://127.0.0.1:8080/ops OPS_LOG_FILE=ops-logs.jsonl PORT=8080 go run server.go
package main

import (
	"bufio"
	"bytes"
	"crypto/ed25519"
	"encoding/base64"
	"encoding/json"
	"fmt"
	"log"
	"net/http"
	"os"
	"runtime"
	"strconv"
	"strings"
	"sync"
	"time"
)

var (
	keys      []ed25519.PublicKey
	base      = os.Getenv("OPS_BASE_URL")
	startedAt = time.Now().UTC().Format(time.RFC3339)
)

// logLine is one line of the log store: a JSON-lines file that survives restarts,
// trimmed to a cap. A capped SQLite table works just as well.
type logLine struct {
	Cursor         string `json:"cursor"`
	Time           string `json:"time"`
	SeverityNumber int    `json:"severityNumber"`
	SeverityText   string `json:"severityText"`
	Body           string `json:"body"`
}

const keepBytes = 32 * 1024 * 1024

var (
	logMutex   sync.Mutex
	logLines   []logLine
	logBytes   int
	lastCursor int64
	logFile    = os.Getenv("OPS_LOG_FILE")
)

func openLogs() {
	if logFile == "" {
		logFile = "ops-logs.jsonl"
	}
	// Cursors start from the clock, so even a lost file never hands out an old
	// cursor for a new line.
	lastCursor = time.Now().UnixMilli()
	file, err := os.Open(logFile)
	if err != nil {
		return
	}
	defer file.Close()
	scanner := bufio.NewScanner(file)
	scanner.Buffer(nil, 1024*1024)
	for scanner.Scan() {
		logBytes += len(scanner.Bytes()) + 1
		var line logLine
		// The last line of a crash can be cut short.
		if json.Unmarshal(scanner.Bytes(), &line) == nil {
			logLines = append(logLines, line)
			lastCursor, _ = strconv.ParseInt(line.Cursor, 10, 64)
		}
	}
}

// writeLog is what the app's logger calls. Scrub secrets and personal data first.
func writeLog(severityNumber int, severityText, body string) {
	logMutex.Lock()
	defer logMutex.Unlock()
	lastCursor++
	line := logLine{strconv.FormatInt(lastCursor, 10), time.Now().UTC().Format(time.RFC3339Nano), severityNumber, severityText, body}
	fmt.Println(severityText, body)
	text, _ := json.Marshal(line)
	text = append(text, '\n')
	// Written before moving on, so the last lines before a crash are on disk.
	if file, err := os.OpenFile(logFile, os.O_APPEND|os.O_CREATE|os.O_WRONLY, 0o600); err == nil {
		file.Write(text)
		file.Close()
	}
	logLines = append(logLines, line)
	logBytes += len(text)
	if logBytes > keepBytes {
		logLines = append([]logLine(nil), logLines[len(logLines)/2:]...)
		var kept bytes.Buffer
		for _, l := range logLines {
			json.NewEncoder(&kept).Encode(l)
		}
		os.WriteFile(logFile, kept.Bytes(), 0o600)
		logBytes = kept.Len()
	}
}

func logPage(query map[string][]string) object {
	logMutex.Lock()
	defer logMutex.Unlock()
	limit, err := strconv.Atoi(strings.Join(query["limit"], ""))
	if err != nil || limit < 1 {
		limit = 100
	} else if limit > 500 {
		limit = 500
	}
	start, page := 0, object{}
	if after, asked := query["after"]; asked {
		start = -1
		for i := len(logLines) - 1; i >= 0; i-- {
			if logLines[i].Cursor == after[0] {
				start = i + 1
				break
			}
		}
		if start < 0 {
			start = 0
			page["gap"] = true
		}
	}
	end := min(start+limit, len(logLines))
	page["lines"] = append([]logLine{}, logLines[start:end]...)
	return page
}

func refusal(header string) (code string) {
	const unauthorized = "unauthorized"
	token, ok := strings.CutPrefix(header, "Bearer ")
	if !ok {
		return unauthorized
	}
	parts := strings.Split(token, ".")
	if len(parts) != 3 {
		return unauthorized
	}
	decode := base64.RawURLEncoding.DecodeString
	rawHead, err1 := decode(parts[0])
	rawClaims, err2 := decode(parts[1])
	signature, err3 := decode(parts[2])
	if err1 != nil || err2 != nil || err3 != nil {
		return unauthorized
	}
	var head struct {
		Alg string `json:"alg"`
	}
	// Only this algorithm, whatever the token asks for.
	if json.Unmarshal(rawHead, &head) != nil || head.Alg != "EdDSA" {
		return unauthorized
	}
	signed := []byte(parts[0] + "." + parts[1])
	verified := false
	for _, key := range keys {
		if len(signature) == ed25519.SignatureSize && ed25519.Verify(key, signed, signature) {
			verified = true
			break
		}
	}
	if !verified {
		return unauthorized
	}
	var claims struct {
		Aud string  `json:"aud"`
		Iat float64 `json:"iat"`
		Exp float64 `json:"exp"`
	}
	if json.Unmarshal(rawClaims, &claims) != nil || claims.Aud != base {
		return unauthorized
	}
	now := float64(time.Now().UnixMilli()) / 1000
	if !(claims.Exp > now) || !(claims.Iat <= now+60) {
		return "clock_skew"
	}
	return ""
}

func reply(w http.ResponseWriter, status int, body any) {
	var out bytes.Buffer
	json.NewEncoder(&out).Encode(body)
	w.Header().Set("Content-Type", "application/json")
	w.Header().Set("Cache-Control", "no-store")
	w.WriteHeader(status)
	w.Write(out.Bytes())
}

type object = map[string]any

func main() {
	for _, encoded := range strings.Split(os.Getenv("OPS_PUBLIC_KEYS"), ",") {
		if raw, err := base64.RawURLEncoding.DecodeString(encoded); err == nil && len(raw) == ed25519.PublicKeySize {
			keys = append(keys, ed25519.PublicKey(raw))
		}
	}
	path := "/" + strings.SplitN(strings.TrimPrefix(strings.TrimPrefix(base, "http://"), "https://"), "/", 2)[1]
	openLogs()
	writeLog(9, "INFO", "Started")
	http.HandleFunc("/", func(w http.ResponseWriter, r *http.Request) {
		if code := refusal(r.Header.Get("Authorization")); code != "" {
			body := object{"error": object{"code": code, "message": "A valid signed token is required."}}
			if code == "clock_skew" {
				body["serverTime"] = time.Now().UTC().Format(time.RFC3339)
			}
			reply(w, 401, body)
			return
		}
		switch r.URL.Path {
		case path:
			reply(w, 200, object{"format": "workbench-ops/1", "app": "reference", "build": "dev", "capabilities": []string{"health", "logs"}})
		case path + "/logs":
			reply(w, 200, logPage(r.URL.Query()))
		case path + "/health":
			var memory runtime.MemStats
			runtime.ReadMemStats(&memory)
			reply(w, 200, object{
				"status":    "pass",
				"version":   "dev",
				"startedAt": startedAt,
				"checks": object{
					// Replace with what would tell you this app is in trouble.
					"memory": []object{{
						"status":        "pass",
						"observedValue": memory.Sys / 1e6,
						"observedUnit":  "MB",
						"time":          time.Now().UTC().Format(time.RFC3339),
					}},
				},
			})
		default:
			reply(w, 404, object{"error": object{"code": "not_found", "message": "Unknown path."}})
		}
	})
	log.Fatal(http.ListenAndServe(os.Getenv("HOST")+":"+os.Getenv("PORT"), nil))
}
