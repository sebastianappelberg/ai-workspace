// A reference implementation of the operations contract, using only Go's
// standard library. Adapt the shape, don't copy the placeholder checks.
// Run: OPS_PUBLIC_KEYS=<key>[,<key>] OPS_BASE_URL=http://127.0.0.1:8080/ops OPS_LOG_FILE=ops-logs.jsonl OPS_STATE_FILE=ops-state.json OPS_SEAL_KEY_FILE=ops-seal-key.json PORT=8080 go run server.go
package main

import (
	"bufio"
	"bytes"
	"crypto/aes"
	"crypto/cipher"
	"crypto/ecdh"
	"crypto/ed25519"
	"crypto/pbkdf2"
	"crypto/rand"
	"crypto/sha256"
	"encoding/base64"
	"encoding/binary"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"log"
	"net/http"
	"net/url"
	"os"
	"regexp"
	"runtime"
	"slices"
	"strconv"
	"strings"
	"sync"
	"time"
	"unicode/utf8"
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

// A queue: decisions the app wants made. Here, two placeholder pairs of
// possible duplicates. A real app lists what it already asks its admins.
// Decisions and the answer to each Idempotency-Key are kept in a file, so a key
// resent after a restart still gets the answer it got the first time.
type pair struct{ ID, A, B string }

var (
	pairs   = []pair{{"pair-1", "Lecture on Kant", "Kant lecture"}, {"pair-2", "Spinoza reading group", "Plato reading group"}}
	actions = []object{{"id": "merge", "label": "Merge", "reversible": false}, {"id": "reject", "label": "Not duplicates", "reversible": false}}
	stateMu sync.Mutex
	state   = struct {
		Decided map[string]string `json:"decided"`
		Keys    map[string]string `json:"keys"`
	}{map[string]string{}, map[string]string{}}
	stateFile = os.Getenv("OPS_STATE_FILE")
)

func openState() {
	if stateFile == "" {
		stateFile = "ops-state.json"
	}
	if raw, err := os.ReadFile(stateFile); err == nil {
		json.Unmarshal(raw, &state)
	}
}

func queueItems() []object {
	stateMu.Lock()
	defer stateMu.Unlock()
	items := []object{}
	for _, p := range pairs {
		if state.Decided[p.ID] != "" {
			continue
		}
		items = append(items, object{
			"id":     p.ID,
			"title":  p.A + " / " + p.B,
			"fields": []object{{"label": "Similarity", "value": "0.9"}},
			"sections": []object{
				{"title": "First", "fields": []object{{"label": "Title", "value": p.A}}},
				{"title": "Second", "fields": []object{{"label": "Title", "value": p.B}}},
			},
			"actions": actions,
		})
	}
	return items
}

func queuePage(query url.Values) object {
	items := queueItems()
	limit, err := strconv.Atoi(query.Get("limit"))
	if err != nil || limit < 1 || limit > 100 {
		limit = 100
	}
	start := 0
	if after := query.Get("after"); after != "" {
		for i, item := range items {
			if item["id"] == after {
				start = i + 1
			}
		}
	}
	end := min(start+limit, len(items))
	page := object{"items": items[start:end]}
	if end < len(items) {
		page["next"] = items[end-1]["id"]
	}
	return page
}

// decide runs an action once per Idempotency-Key, and answers a repeat the same.
func decide(item, action, key string) string {
	stateMu.Lock()
	defer stateMu.Unlock()
	if known := state.Keys[key]; known != "" {
		return known
	}
	result := "conflict"
	for _, p := range pairs {
		if p.ID != item {
			continue
		}
		switch state.Decided[item] {
		case "":
			result = "done"
			state.Decided[item] = action
		case action:
			result = "already_done"
		}
	}
	state.Keys[key] = result
	raw, _ := json.Marshal(state)
	os.WriteFile(stateFile, raw, 0o600)
	return result
}

// write names the request a token must be for, when it changes something: its
// path, its Idempotency-Key and the hash of its exact body.
type write struct{ path, key, bdh string }

func refusal(header string, w *write) (code string) {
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
		Htm string  `json:"htm"`
		Htu string  `json:"htu"`
		Idk string  `json:"idk"`
		Bdh string  `json:"bdh"`
	}
	if json.Unmarshal(rawClaims, &claims) != nil || claims.Aud != base {
		return unauthorized
	}
	// A write must name its method, path, Idempotency-Key and body.
	if w != nil && (claims.Htm != "POST" || claims.Htu != w.path || w.key == "" || claims.Idk != w.key || claims.Bdh != w.bdh) {
		return unauthorized
	}
	now := float64(time.Now().UnixMilli()) / 1000
	if !(claims.Exp > now) || !(claims.Iat <= now+60) {
		return "clock_skew"
	}
	return ""
}

// Operations: what the app's admins can do, with typed input. Here a search,
// a setting, accounts and API tokens. A real app lists what its admin pages do.
// Secrets are sealed between the owner's browser and the app: the private
// sealing key stays in a 0600 file, outside the database and its backups.
type sealingKey struct {
	Kid string `json:"kid"`
	X   string `json:"x"`
	D   string `json:"d"`
}

var sealKey sealingKey

func openSealKey() {
	file := os.Getenv("OPS_SEAL_KEY_FILE")
	if file == "" {
		file = "ops-seal-key.json"
	}
	if raw, err := os.ReadFile(file); err == nil && json.Unmarshal(raw, &sealKey) == nil {
		return
	}
	private, err := ecdh.X25519().GenerateKey(rand.Reader)
	if err != nil {
		log.Fatal(err)
	}
	encode := base64.RawURLEncoding.EncodeToString
	sealKey = sealingKey{"seal-" + time.Now().UTC().Format("2006-01-02"), encode(private.PublicKey().Bytes()), encode(private.Bytes())}
	raw, _ := json.Marshal(sealKey)
	if err := os.WriteFile(file, raw, 0o600); err != nil {
		log.Fatal(err)
	}
}

// contentKey is the Concat KDF for ECDH-ES with A256GCM: one round of SHA-256.
func contentKey(shared []byte) []byte {
	part := func(b []byte) []byte { return append(binary.BigEndian.AppendUint32(nil, uint32(len(b))), b...) }
	h := sha256.New()
	h.Write([]byte{0, 0, 0, 1})
	h.Write(shared)
	h.Write(part([]byte("A256GCM")))
	h.Write(part(nil))
	h.Write(part(nil))
	h.Write([]byte{0, 0, 1, 0})
	return h.Sum(nil)
}

type jweHeader struct {
	Alg string `json:"alg"`
	Enc string `json:"enc"`
	Kid string `json:"kid,omitempty"`
	Zip string `json:"zip,omitempty"`
	Epk struct {
		Kty string `json:"kty"`
		Crv string `json:"crv"`
		X   string `json:"x"`
	} `json:"epk"`
}

// openSealed opens a value sealed to this app's key. Anything else fails.
func openSealed(value string) (string, error) {
	decode := base64.RawURLEncoding.DecodeString
	parts := strings.Split(value, ".")
	if len(parts) != 5 || parts[1] != "" {
		return "", errors.New("not sealed")
	}
	rawHeader, err := decode(parts[0])
	var header jweHeader
	if err != nil || json.Unmarshal(rawHeader, &header) != nil {
		return "", errors.New("not sealed")
	}
	// Only this algorithm and this key, whatever the value asks for.
	if header.Alg != "ECDH-ES" || header.Enc != "A256GCM" || header.Zip != "" || header.Epk.Kty != "OKP" || header.Epk.Crv != "X25519" {
		return "", errors.New("wrong algorithm")
	}
	if header.Kid != sealKey.Kid {
		return "", errors.New("unknown key")
	}
	d, _ := decode(sealKey.D)
	private, err := ecdh.X25519().NewPrivateKey(d)
	if err != nil {
		return "", err
	}
	epk, err := decode(header.Epk.X)
	if err != nil {
		return "", err
	}
	public, err := ecdh.X25519().NewPublicKey(epk)
	if err != nil {
		return "", err
	}
	shared, err := private.ECDH(public)
	if err != nil {
		return "", err
	}
	iv, err1 := decode(parts[2])
	text, err2 := decode(parts[3])
	tag, err3 := decode(parts[4])
	if err1 != nil || err2 != nil || err3 != nil || len(iv) != 12 || len(tag) != 16 {
		return "", errors.New("not sealed")
	}
	block, _ := aes.NewCipher(contentKey(shared))
	gcm, _ := cipher.NewGCM(block)
	plain, err := gcm.Open(nil, iv, append(text, tag...), []byte(parts[0]))
	if err != nil {
		return "", errors.New("doesn't open")
	}
	return string(plain), nil
}

// sealTo seals a secret output to the browser's one-time key, sent as "seal".
func sealTo(x string, plaintext string) (string, error) {
	encode := base64.RawURLEncoding.EncodeToString
	raw, err := base64.RawURLEncoding.DecodeString(x)
	if err != nil {
		return "", err
	}
	recipient, err := ecdh.X25519().NewPublicKey(raw)
	if err != nil {
		return "", err
	}
	ephemeral, err := ecdh.X25519().GenerateKey(rand.Reader)
	if err != nil {
		return "", err
	}
	shared, err := ephemeral.ECDH(recipient)
	if err != nil {
		return "", err
	}
	var header jweHeader
	header.Alg, header.Enc = "ECDH-ES", "A256GCM"
	header.Epk.Kty, header.Epk.Crv, header.Epk.X = "OKP", "X25519", encode(ephemeral.PublicKey().Bytes())
	rawHeader, _ := json.Marshal(header)
	protected := encode(rawHeader)
	iv := make([]byte, 12)
	rand.Read(iv)
	block, _ := aes.NewCipher(contentKey(shared))
	gcm, _ := cipher.NewGCM(block)
	sealed := gcm.Seal(nil, iv, []byte(plaintext), []byte(protected))
	text, tag := sealed[:len(sealed)-16], sealed[len(sealed)-16:]
	return protected + ".." + encode(iv) + "." + encode(text) + "." + encode(tag), nil
}

type field struct {
	Type      string   `json:"type,omitempty"`
	Enum      []string `json:"enum,omitempty"`
	MinLength int      `json:"minLength,omitempty"`
	MaxLength int      `json:"maxLength,omitempty"`
	Pattern   string   `json:"pattern,omitempty"`
	Minimum   *int64   `json:"minimum,omitempty"`
	Secret    bool     `json:"x-secret,omitempty"`
}
type schema struct {
	Type       string           `json:"type"`
	Required   []string         `json:"required,omitempty"`
	Properties map[string]field `json:"properties"`
	// The order a form shows them in: JSON objects keep the order written.
	order []string
}

// MarshalJSON keeps the properties in the order the owner should see them.
func (s schema) MarshalJSON() ([]byte, error) {
	var out bytes.Buffer
	out.WriteString(`{"type":"object"`)
	if len(s.Required) > 0 {
		required, _ := json.Marshal(s.Required)
		out.WriteString(`,"required":` + string(required))
	}
	out.WriteString(`,"properties":{`)
	for i, name := range s.order {
		if i > 0 {
			out.WriteByte(',')
		}
		key, _ := json.Marshal(name)
		value, _ := json.Marshal(s.Properties[name])
		out.Write(key)
		out.WriteByte(':')
		out.Write(value)
	}
	out.WriteString("}}")
	return out.Bytes(), nil
}

type operation struct {
	ID            string   `json:"id"`
	Title         string   `json:"title"`
	Description   string   `json:"description,omitempty"`
	Kind          string   `json:"kind"`
	Group         string   `json:"group"`
	Reversible    *bool    `json:"reversible,omitempty"`
	Destructive   *bool    `json:"destructive,omitempty"`
	Input         schema   `json:"input"`
	SecretOutputs []string `json:"secretOutputs,omitempty"`
}

func props(names []string, fields ...field) schema {
	s := schema{Type: "object", Properties: map[string]field{}, order: names}
	for i, name := range names {
		s.Properties[name] = fields[i]
	}
	return s
}

var (
	yes, no = true, false
	one     = int64(1)
	catalog = []operation{
		{ID: "notes.search", Title: "Search notes", Kind: "read", Group: "Notes",
			Input: props([]string{"q", "page"}, field{Type: "string", MaxLength: 100}, field{Type: "integer", Minimum: &one})},
		{ID: "settings.greeting", Title: "Set the greeting", Description: "The line shown above the front page.", Kind: "write", Group: "Settings", Reversible: &yes, Destructive: &no,
			Input: func() schema {
				s := props([]string{"greeting"}, field{Type: "string", MaxLength: 80})
				s.Required = []string{"greeting"}
				return s
			}()},
		{ID: "accounts.create", Title: "Create an account", Kind: "write", Group: "Accounts", Reversible: &no, Destructive: &no,
			Input: func() schema {
				s := props([]string{"username", "password", "role"}, field{Type: "string", Pattern: "^[a-z0-9_]{3,20}$"}, field{Type: "string", Secret: true, MinLength: 10}, field{Enum: []string{"member", "moderator", "admin"}})
				s.Required = []string{"username", "password", "role"}
				return s
			}()},
		{ID: "tokens.mint", Title: "Mint an API token for an account", Kind: "write", Group: "Accounts", Reversible: &yes, Destructive: &no, SecretOutputs: []string{"token"},
			Input: func() schema {
				s := props([]string{"account", "name"}, field{Type: "integer", Minimum: &one}, field{Type: "string", MaxLength: 40})
				s.Required = []string{"account"}
				return s
			}()},
		{ID: "accounts.delete", Title: "Delete an account", Kind: "write", Group: "Accounts", Reversible: &no, Destructive: &yes,
			Input: func() schema {
				s := props([]string{"account"}, field{Type: "integer", Minimum: &one})
				s.Required = []string{"account"}
				return s
			}()},
	}
)

func findOperation(id string) *operation {
	for i := range catalog {
		if catalog[i].ID == id {
			return &catalog[i]
		}
	}
	return nil
}

type fieldError struct {
	Field   string `json:"field,omitempty"`
	Message string `json:"message"`
}

// inputErrors checks an input against an operation's own schema.
func inputErrors(op *operation, input map[string]json.RawMessage) []fieldError {
	errs := []fieldError{}
	for name := range input {
		if _, ok := op.Input.Properties[name]; !ok {
			errs = append(errs, fieldError{name, "Unknown input."})
		}
	}
	for _, name := range op.Input.order {
		f := op.Input.Properties[name]
		raw, present := input[name]
		if !present {
			if slices.Contains(op.Input.Required, name) {
				errs = append(errs, fieldError{name, "Required."})
			}
			continue
		}
		if f.Type == "integer" {
			var n int64
			if json.Unmarshal(raw, &n) != nil || (f.Minimum != nil && n < *f.Minimum) {
				errs = append(errs, fieldError{name, "Must be a whole number in range."})
			}
			continue
		}
		var text string
		if json.Unmarshal(raw, &text) != nil {
			errs = append(errs, fieldError{name, "Must be text."})
			continue
		}
		if f.Secret {
			continue // Checked once opened.
		}
		length := utf8.RuneCountInString(text)
		switch {
		case f.Enum != nil && !slices.Contains(f.Enum, text):
			errs = append(errs, fieldError{name, "Isn't one of the choices."})
		case (f.MaxLength > 0 && length > f.MaxLength) || length < f.MinLength:
			errs = append(errs, fieldError{name, "Has the wrong length."})
		case f.Pattern != "" && !regexp.MustCompile(f.Pattern).MatchString(text):
			errs = append(errs, fieldError{name, "Doesn't have the expected form."})
		}
	}
	return errs
}

// readInput is a read's query as its input, typed by its schema.
func readInput(op *operation, query url.Values) map[string]json.RawMessage {
	input := map[string]json.RawMessage{}
	for name, values := range query {
		value := values[0]
		if f, ok := op.Input.Properties[name]; ok && f.Type == "integer" {
			if _, err := strconv.ParseInt(value, 10, 64); err == nil {
				input[name] = json.RawMessage(value)
				continue
			}
		}
		input[name], _ = json.Marshal(value)
	}
	return input
}

func runRead(input map[string]json.RawMessage) object {
	var q string
	page := int64(1)
	json.Unmarshal(input["q"], &q)
	json.Unmarshal(input["page"], &page)
	found := []object{}
	for i := 1; i <= 25; i++ {
		title := fmt.Sprintf("Note %d", i)
		if strings.Contains(strings.ToLower(title), strings.ToLower(q)) {
			found = append(found, object{"id": i, "title": title})
		}
	}
	start := min(int((page-1)*10), len(found))
	end := min(start+10, len(found))
	out := object{"notes": found[start:end]}
	if end < len(found) {
		out["next"] = page + 1
	}
	return out
}

type answer struct {
	Result  string       `json:"result"`
	Message string       `json:"message"`
	Output  object       `json:"output,omitempty"`
	Errors  []fieldError `json:"errors,omitempty"`
}
type account struct {
	ID       int64  `json:"id"`
	Username string `json:"username"`
	Role     string `json:"role"`
	Password string `json:"password"`
}
type keyed struct {
	Operation string  `json:"operation"`
	Bdh       string  `json:"bdh"`
	Answer    *answer `json:"answer"`
}

var ops = struct {
	Greeting string           `json:"greeting"`
	Accounts []account        `json:"accounts"`
	Tokens   []object         `json:"tokens"`
	Keys     map[string]keyed `json:"keys"`
}{Keys: map[string]keyed{}}

func opsFile() string { return stateFile + ".operations" }
func openOperations() {
	if raw, err := os.ReadFile(opsFile()); err == nil {
		json.Unmarshal(raw, &ops)
	}
	if ops.Keys == nil {
		ops.Keys = map[string]keyed{}
	}
}

func hashSecret(value string) string {
	key, _ := pbkdf2.Key(sha256.New, value, []byte("reference-salt"), 100_000, 32)
	return base64.RawURLEncoding.EncodeToString(key)
}

type writeBody struct {
	Input  map[string]json.RawMessage `json:"input"`
	Reason string                     `json:"reason"`
	Seal   *struct {
		Kty string `json:"kty"`
		Crv string `json:"crv"`
		X   string `json:"x"`
	} `json:"seal"`
}

// runWrite runs one write once per Idempotency-Key. The key is recorded with
// the change in one write of the state file, as a database would in one
// transaction; a key found without an answer was interrupted, so it's unknown.
func runWrite(op *operation, key, bdh string, body writeBody) answer {
	stateMu.Lock()
	defer stateMu.Unlock()
	if known, ok := ops.Keys[key]; ok {
		if known.Operation != op.ID || known.Bdh != bdh {
			return answer{Result: "conflict", Message: "This key was already used for a different request."}
		}
		if known.Answer == nil {
			return answer{Result: "unknown", Message: "An earlier attempt was interrupted. Check before retrying."}
		}
		return *known.Answer
	}
	result := act(op, body)
	ops.Keys[key] = keyed{op.ID, bdh, &result}
	raw, _ := json.Marshal(ops)
	os.WriteFile(opsFile(), raw, 0o600)
	// The trail: what was asked, with each secret replaced, never its value.
	trail := map[string]any{}
	for name, value := range body.Input {
		if op.Input.Properties[name].Secret {
			trail[name] = "[secret]"
		} else {
			trail[name] = value
		}
	}
	shown, _ := json.Marshal(trail)
	writeLog(9, "INFO", fmt.Sprintf("Operation %s by workbench: %s %s reason %q", op.ID, result.Result, shown, body.Reason))
	return result
}

func act(op *operation, body writeBody) answer {
	refused := func(errs []fieldError) answer {
		return answer{Result: "refused", Message: errs[0].Message, Errors: errs}
	}
	if body.Input == nil {
		return refused([]fieldError{{Message: "The input must be an object."}})
	}
	errs := inputErrors(op, body.Input)
	// Secret inputs open here, or the request is refused: never plaintext.
	secrets := map[string]string{}
	for name, f := range op.Input.Properties {
		var sealed string
		if !f.Secret || json.Unmarshal(body.Input[name], &sealed) != nil {
			continue
		}
		plain, err := openSealed(sealed)
		if err != nil {
			errs = append(errs, fieldError{name, "Must be sealed to the app's current key."})
		} else if utf8.RuneCountInString(plain) < f.MinLength {
			errs = append(errs, fieldError{name, "Too short."})
		}
		secrets[name] = plain
	}
	if len(errs) > 0 {
		return refused(errs)
	}
	text := func(name string) string { var s string; json.Unmarshal(body.Input[name], &s); return s }
	number := func(name string) int64 { var n int64; json.Unmarshal(body.Input[name], &n); return n }
	switch op.ID {
	case "settings.greeting":
		if ops.Greeting == text("greeting") {
			return answer{Result: "already_done", Message: "The greeting was already that."}
		}
		ops.Greeting = text("greeting")
		return answer{Result: "done", Message: "Greeting changed."}
	case "accounts.create":
		for _, a := range ops.Accounts {
			if a.Username == text("username") {
				return refused([]fieldError{{"username", "That name is taken."}})
			}
		}
		id := int64(len(ops.Accounts) + 1)
		ops.Accounts = append(ops.Accounts, account{id, text("username"), text("role"), hashSecret(secrets["password"])})
		return answer{Result: "done", Message: "Account " + text("username") + " created.", Output: object{"id": id}}
	case "tokens.mint":
		found := false
		for _, a := range ops.Accounts {
			found = found || a.ID == number("account")
		}
		if !found {
			return refused([]fieldError{{"account", "No such account."}})
		}
		raw := make([]byte, 24)
		rand.Read(raw)
		token := "ref_" + base64.RawURLEncoding.EncodeToString(raw)
		sealed, err := sealTo(body.Seal.X, token)
		if err != nil {
			return refused([]fieldError{{Message: "The seal isn't a usable key."}})
		}
		id := len(ops.Tokens) + 1
		// Only the token's hash is kept; the answer keeps it sealed.
		ops.Tokens = append(ops.Tokens, object{"id": id, "account": number("account"), "hash": hashSecret(token)})
		return answer{Result: "done", Message: "Token minted.", Output: object{"id": id, "token": sealed}}
	case "accounts.delete":
		for i, a := range ops.Accounts {
			if a.ID == number("account") {
				ops.Accounts = append(ops.Accounts[:i], ops.Accounts[i+1:]...)
				return answer{Result: "done", Message: "Account deleted."}
			}
		}
		return answer{Result: "already_done", Message: "There's no such account."}
	}
	return refused([]fieldError{{Message: "Not implemented."}})
}

// serveOperation answers GET and POST {base}/operations/{id}.
func serveOperation(w http.ResponseWriter, r *http.Request, id, key, bdh string, raw []byte) {
	op := findOperation(id)
	if op == nil {
		reply(w, 404, object{"error": object{"code": "not_found", "message": "No such operation."}})
		return
	}
	if r.Method == http.MethodGet {
		if op.Kind != "read" {
			reply(w, 405, object{"error": object{"code": "method", "message": "A write is sent with POST."}})
			return
		}
		input := readInput(op, r.URL.Query())
		if errs := inputErrors(op, input); len(errs) > 0 {
			reply(w, 422, object{"error": object{"code": "invalid_input", "message": errs[0].Message, "fields": errs}})
			return
		}
		reply(w, 200, object{"output": runRead(input)})
		return
	}
	if r.Method != http.MethodPost || op.Kind != "write" {
		reply(w, 405, object{"error": object{"code": "method", "message": "A read is sent with GET."}})
		return
	}
	var body writeBody
	if json.Unmarshal(raw, &body) != nil {
		reply(w, 400, object{"error": object{"code": "bad_request", "message": "The body isn't a JSON object."}})
		return
	}
	sealed := len(op.SecretOutputs) > 0
	validSeal := body.Seal != nil && body.Seal.Kty == "OKP" && body.Seal.Crv == "X25519" && len(body.Seal.X) == 43
	if sealed != validSeal || (!sealed && body.Seal != nil) {
		reply(w, 400, object{"error": object{"code": "bad_request", "message": "\"seal\" must be a public X25519 key exactly when the operation has secret outputs."}})
		return
	}
	reply(w, 200, runWrite(op, key, bdh, body))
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
	openState()
	openOperations()
	openSealKey()
	writeLog(9, "INFO", "Started")
	http.HandleFunc("/", func(w http.ResponseWriter, r *http.Request) {
		// A write's body is read first: its token names the hash of these bytes.
		raw, err := io.ReadAll(io.LimitReader(r.Body, 256*1024+1))
		if err != nil {
			reply(w, 400, object{"error": object{"code": "bad_request", "message": "The body couldn't be read."}})
			return
		}
		if len(raw) > 256*1024 {
			reply(w, 413, object{"error": object{"code": "too_large", "message": "The body is over 256 KB."}})
			return
		}
		digest := sha256.Sum256(raw)
		bdh := base64.RawURLEncoding.EncodeToString(digest[:])
		var asked *write
		if r.Method == http.MethodPost {
			asked = &write{strings.TrimPrefix(r.URL.EscapedPath(), path), r.Header.Get("Idempotency-Key"), bdh}
		}
		if code := refusal(r.Header.Get("Authorization"), asked); code != "" {
			body := object{"error": object{"code": code, "message": "A valid signed token is required."}}
			if code == "clock_skew" {
				body["serverTime"] = time.Now().UTC().Format(time.RFC3339)
			}
			reply(w, 401, body)
			return
		}
		if id, ok := strings.CutPrefix(r.URL.Path, path+"/operations/"); ok && !strings.Contains(id, "/") {
			serveOperation(w, r, id, r.Header.Get("Idempotency-Key"), bdh, raw)
			return
		}
		if asked != nil {
			// /queues/{queue}/items/{item}/actions/{action}
			parts := strings.Split(strings.TrimPrefix(r.URL.Path, path), "/")
			if len(parts) != 7 || parts[1] != "queues" || parts[2] != "duplicates" || parts[3] != "items" || parts[5] != "actions" || (parts[6] != "merge" && parts[6] != "reject") {
				reply(w, 404, object{"error": object{"code": "not_found", "message": "No such action."}})
				return
			}
			reply(w, 200, object{"result": decide(parts[4], parts[6], asked.key)})
			return
		}
		if r.Method != http.MethodGet {
			reply(w, 405, object{"error": object{"code": "method", "message": "Only actions and operations are written."}})
			return
		}
		switch r.URL.Path {
		case path:
			reply(w, 200, object{"format": "workbench-ops/1", "app": "reference", "build": "dev", "capabilities": []string{"health", "logs", "queues", "operations"}})
		case path + "/operations":
			reply(w, 200, object{"sealKey": object{"kty": "OKP", "crv": "X25519", "kid": sealKey.Kid, "x": sealKey.X}, "operations": catalog})
		case path + "/queues":
			reply(w, 200, object{"queues": []object{{"id": "duplicates", "title": "Possible duplicates", "open": len(queueItems())}}})
		case path + "/queues/duplicates":
			reply(w, 200, queuePage(r.URL.Query()))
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
