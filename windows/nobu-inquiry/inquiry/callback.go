package inquiry

import (
	"bytes"
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"net"
	"net/http"
	"regexp"
	"strings"
	"sync"
)

const CallbackURL = "https://ext.umkms.com/nobu/callback/payment-out"
const callbackPartnerID = "80ae49508d9e4393a2adc2d29d1eaa09"

var decimalAmount = regexp.MustCompile(`^[0-9]+(?:\.[0-9]+)?$`)

// Callback contains an immutable snapshot of an eligible inquiry's network_data.
// Copies share the same single-use state; obtain a new inquiry to prepare another.
type Callback struct {
	body    string
	preview string
	state   *callbackState
}

type callbackState struct {
	mu   sync.Mutex
	used bool
}

// PrepareCallback validates the inquiry without changing any callback values.
func PrepareCallback(uuid string, result Result) (*Callback, error) {
	normalized, err := NormalizeUUID(uuid)
	if err != nil {
		return nil, err
	}
	if result.StatusCode != http.StatusOK {
		return nil, errors.New("Callback ditolak: inquiry harus HTTP 200.")
	}
	if len(result.Body) > MaxResponseBytes {
		return nil, errors.New("Callback ditolak: respons inquiry melebihi 1 MiB.")
	}
	decoder := json.NewDecoder(strings.NewReader(result.Body))
	decoder.UseNumber()
	if err := uniqueJSONValue(decoder, 0); err != nil {
		return nil, fmt.Errorf("Callback ditolak: JSON inquiry tidak valid: %w", err)
	}
	if _, err := decoder.Token(); err != io.EOF {
		return nil, errors.New("Callback ditolak: respons harus satu objek JSON.")
	}
	outer, err := callbackObject(json.RawMessage(result.Body), "respons")
	if err != nil {
		return nil, err
	}
	var statCode int
	if json.Unmarshal(outer["stat_code"], &statCode) != nil || statCode != 200 {
		return nil, errors.New("Callback ditolak: stat_code inquiry harus 200.")
	}
	if _, exists := outer["originalPartnerReferenceNo"]; exists {
		if err := callbackReference(outer, "originalPartnerReferenceNo", normalized); err != nil {
			return nil, err
		}
	}
	data, err := callbackObject(outer["data"], "data")
	if err != nil {
		return nil, err
	}
	if err := callbackReference(data, "transaction_id", normalized); err != nil {
		return nil, err
	}
	if _, exists := data["network_reference"]; exists {
		if err := callbackReference(data, "network_reference", normalized); err != nil {
			return nil, err
		}
	}
	if _, exists := data["originalPartnerReferenceNo"]; exists {
		if err := callbackReference(data, "originalPartnerReferenceNo", normalized); err != nil {
			return nil, err
		}
	}
	network, err := callbackObject(data["network_data"], "data.network_data")
	if err != nil {
		return nil, err
	}
	for _, key := range []string{"responseCode", "responseMessage", "originalPartnerReferenceNo", "serviceCode", "latestTransactionStatus", "transactionStatusDesc"} {
		if _, err := callbackString(network, key); err != nil {
			return nil, err
		}
	}
	if err := callbackReference(network, "originalPartnerReferenceNo", normalized); err != nil {
		return nil, err
	}
	code, _ := callbackString(network, "responseCode")
	status, _ := callbackString(network, "latestTransactionStatus")
	description, _ := callbackString(network, "transactionStatusDesc")
	successful := strings.TrimSpace(status) == "00" && strings.EqualFold(strings.TrimSpace(description), "Success")
	failed := strings.TrimSpace(status) == "06" && strings.EqualFold(strings.TrimSpace(description), "Failed")
	if code != "2003600" || (!successful && !failed) {
		return nil, errors.New("Callback ditolak: network_data harus 2003600 dengan 00 / Success atau 06 / Failed.")
	}
	expectedStatus := "success"
	if failed {
		expectedStatus = "failed"
	}
	if _, exists := data["status"]; exists {
		status, err := callbackString(data, "status")
		if err != nil || !strings.EqualFold(strings.TrimSpace(status), expectedStatus) {
			return nil, fmt.Errorf("Callback ditolak: data.status bukan %s.", expectedStatus)
		}
	}
	if raw, exists := data["is_paid"]; exists {
		var paid bool
		if json.Unmarshal(raw, &paid) != nil || bytes.Equal(bytes.TrimSpace(raw), []byte("null")) || paid != successful {
			return nil, fmt.Errorf("Callback ditolak: data.is_paid bukan %t.", successful)
		}
	}
	for _, key := range []string{"beneficiaryAccountNo", "beneficiaryBankCode", "sourceAccountNo", "referenceNumber"} {
		if _, exists := network[key]; successful || exists {
			if _, err := callbackString(network, key); err != nil {
				return nil, err
			}
		}
	}
	amount, err := callbackObject(network["amount"], "amount")
	if err != nil {
		return nil, err
	}
	value, err := callbackString(amount, "value")
	if err != nil {
		return nil, err
	}
	if !decimalAmount.MatchString(value) {
		return nil, errors.New("Callback ditolak: amount.value harus string desimal nonnegatif.")
	}
	if _, err := callbackString(amount, "currency"); err != nil {
		return nil, err
	}
	if _, exists := network["additionalInfo"]; successful || exists {
		additional, err := callbackObject(network["additionalInfo"], "additionalInfo")
		if err != nil {
			return nil, err
		}
		for _, key := range []string{"beneficiaryAccountName", "referenceNo"} {
			if _, err := callbackString(additional, key); err != nil {
				return nil, err
			}
		}
	}
	body := string(data["network_data"])
	var preview bytes.Buffer
	if err := json.Indent(&preview, []byte(body), "", "    "); err != nil {
		return nil, fmt.Errorf("Callback ditolak: %w", err)
	}
	return &Callback{body: body, preview: preview.String(), state: &callbackState{}}, nil
}

func callbackObject(raw json.RawMessage, name string) (map[string]json.RawMessage, error) {
	var object map[string]json.RawMessage
	if json.Unmarshal(raw, &object) != nil || object == nil {
		return nil, fmt.Errorf("Callback ditolak: %s harus objek JSON.", name)
	}
	return object, nil
}

func callbackString(object map[string]json.RawMessage, key string) (string, error) {
	var value string
	if json.Unmarshal(object[key], &value) != nil || strings.TrimSpace(value) == "" {
		return "", fmt.Errorf("Callback ditolak: %s harus string terisi.", key)
	}
	return value, nil
}

func callbackReference(object map[string]json.RawMessage, key, expected string) error {
	value, err := callbackString(object, key)
	if err != nil {
		return err
	}
	normalized, err := NormalizeUUID(value)
	if err != nil || normalized != expected {
		return fmt.Errorf("Callback ditolak: %s tidak cocok dengan UUID inquiry.", key)
	}
	return nil
}

// uniqueJSONValue rejects duplicate keys, including escaped aliases, at every depth.
func uniqueJSONValue(decoder *json.Decoder, depth int) error {
	if depth > 100 {
		return errors.New("JSON terlalu dalam")
	}
	token, err := decoder.Token()
	if err != nil {
		return err
	}
	delim, nested := token.(json.Delim)
	if !nested {
		return nil
	}
	switch delim {
	case '{':
		seen := make(map[string]struct{})
		for decoder.More() {
			key, err := decoder.Token()
			if err != nil {
				return err
			}
			name, ok := key.(string)
			if !ok {
				return errors.New("nama field bukan string")
			}
			if _, exists := seen[name]; exists {
				return fmt.Errorf("field duplikat %q", name)
			}
			seen[name] = struct{}{}
			if err := uniqueJSONValue(decoder, depth+1); err != nil {
				return err
			}
		}
	case '[':
		for decoder.More() {
			if err := uniqueJSONValue(decoder, depth+1); err != nil {
				return err
			}
		}
	default:
		return errors.New("penutup JSON tidak diharapkan")
	}
	_, err = decoder.Token()
	return err
}

// Preview returns pretty JSON for the exact network_data snapshot; it never sends.
func (c *Callback) Preview() string {
	if c == nil {
		return ""
	}
	return c.preview
}

// Send consumes the callback before any request, even if sending fails.
func (c *Callback) Send(ctx context.Context, client *Client) (Result, error) {
	if c == nil || c.state == nil {
		return Result{}, errors.New("Callback belum disiapkan dari inquiry yang memenuhi syarat.")
	}
	c.state.mu.Lock()
	if c.state.used {
		c.state.mu.Unlock()
		return Result{}, errors.New("Callback sudah digunakan. Hasil callback belum diketahui; tidak ada retry otomatis. Periksa status sebelum mengirim ulang, lalu lakukan inquiry baru.")
	}
	c.state.used = true
	c.state.mu.Unlock()
	if client == nil || client.http == nil {
		return Result{}, callbackError(errors.New("client tidak tersedia"))
	}
	ctx, cancel := context.WithTimeout(ctx, Timeout)
	defer cancel()
	request, err := http.NewRequestWithContext(ctx, http.MethodPost, CallbackURL, strings.NewReader(c.body))
	if err != nil {
		return Result{}, callbackError(err)
	}
	request.Header.Set("X-Partner-Id", callbackPartnerID)
	request.Header.Set("Content-Type", "application/json")
	request.GetBody = nil
	response, err := client.http.Do(request)
	if err != nil {
		return Result{}, callbackError(err)
	}
	defer response.Body.Close()
	body, err := io.ReadAll(io.LimitReader(response.Body, MaxResponseBytes+1))
	if err != nil {
		return Result{StatusCode: response.StatusCode}, callbackError(err)
	}
	if len(body) > MaxResponseBytes {
		return Result{StatusCode: response.StatusCode}, callbackError(errors.New("respons melebihi batas 1 MiB; tidak ditampilkan sebagian"))
	}
	return Result{StatusCode: response.StatusCode, Body: string(body)}, nil
}

func callbackError(err error) error {
	message := "Permintaan callback gagal"
	var network net.Error
	if errors.Is(err, context.DeadlineExceeded) || errors.As(err, &network) && network.Timeout() {
		message = "Callback melewati batas waktu 20 detik"
	} else if errors.Is(err, context.Canceled) {
		message = "Callback dibatalkan"
	}
	return fmt.Errorf("%s (%v). Hasil callback belum diketahui; tidak ada retry otomatis. Periksa status sebelum mengirim ulang, lalu lakukan inquiry baru.", message, err)
}
