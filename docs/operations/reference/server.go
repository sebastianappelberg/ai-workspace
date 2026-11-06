// A reference implementation of the operations contract, using only Go's
// standard library. Adapt the shape, don't copy the placeholder checks.
// Run: OPS_PUBLIC_KEYS=<key>[,<key>] OPS_BASE_URL=http://127.0.0.1:8080/ops PORT=8080 go run server.go
package main

import (
	"bytes"
	"crypto/ed25519"
	"encoding/base64"
	"encoding/json"
	"log"
	"net/http"
	"os"
	"runtime"
	"strings"
	"time"
)

var (
	keys      []ed25519.PublicKey
	base      = os.Getenv("OPS_BASE_URL")
	startedAt = time.Now().UTC().Format(time.RFC3339)
)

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
			reply(w, 200, object{"format": "workbench-ops/1", "app": "reference", "build": "dev", "capabilities": []string{"health"}})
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
