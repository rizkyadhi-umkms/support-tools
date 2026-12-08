// Package inquiry implements the fixed Nobu inquiry and manually confirmed callback.
package inquiry

import (
	"bytes"
	"context"
	"crypto/tls"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"net"
	"net/http"
	"regexp"
	"strings"
	"time"
)

const BaseURL = "http://35.240.247.180:6666/nobu/inquiry-status/"
const PartnerID = "5e9b0de6328fc22463c0c38f7b58063c"
const Timeout = 20 * time.Second
const MaxResponseBytes = 1024 * 1024

var uuidPattern = regexp.MustCompile(`(?i)^(?:[0-9a-f]{32}|[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})$`)

func NormalizeUUID(input string) (string, error) {
	value := strings.TrimSpace(input)
	if !uuidPattern.MatchString(value) {
		return "", errors.New("UUID transaksi tidak valid. Gunakan UUID 8-4-4-4-12 atau 32 karakter heksadesimal.")
	}
	return strings.ToLower(strings.ReplaceAll(value, "-", "")), nil
}

func URL(input string) (string, error) {
	uuid, err := NormalizeUUID(input)
	if err != nil {
		return "", err
	}
	return BaseURL + uuid[:8] + "-" + uuid[8:12] + "-" + uuid[12:16] + "-" + uuid[16:20] + "-" + uuid[20:], nil
}

// Curl is a single-line command suitable for Windows Command Prompt (cmd.exe).
func Curl(input string) (string, error) {
	url, err := URL(input)
	if err != nil {
		return "", err
	}
	return fmt.Sprintf(`curl.exe --request GET "%s" --header "X-Partner-Id: %s"`, url, PartnerID), nil
}

type Result struct {
	StatusCode int
	Body       string
}

func (r Result) Display() string {
	body := r.Body
	var formatted bytes.Buffer
	if json.Indent(&formatted, []byte(body), "", "    ") == nil {
		body = formatted.String()
	}
	if body == "" {
		body = "(respons kosong)"
	}
	return fmt.Sprintf("HTTP %d\r\n%s", r.StatusCode, body)
}

type Client struct{ http *http.Client }

func NewClient() *Client {
	transport := &http.Transport{
		Proxy:                 http.ProxyFromEnvironment,
		DialContext:           (&net.Dialer{Timeout: Timeout}).DialContext,
		DisableKeepAlives:     true, // No reuse-triggered transparent GET retries.
		ResponseHeaderTimeout: Timeout,
		TLSNextProto:          make(map[string]func(string, *tls.Conn) http.RoundTripper),
	}
	return &Client{http: &http.Client{
		Transport: transport, Timeout: Timeout,
		CheckRedirect: func(_ *http.Request, _ []*http.Request) error { return http.ErrUseLastResponse },
	}}
}

func (c *Client) Inquire(ctx context.Context, input string) (Result, error) {
	url, err := URL(input)
	if err != nil {
		return Result{}, err
	}
	request, err := http.NewRequestWithContext(ctx, http.MethodGet, url, nil)
	if err != nil {
		return Result{}, err
	}
	request.Header.Set("X-Partner-Id", PartnerID)
	request.Header.Set("Cache-Control", "no-store")
	response, err := c.http.Do(request)
	if err != nil {
		return Result{}, transportError(err)
	}
	defer response.Body.Close()
	body, err := io.ReadAll(io.LimitReader(response.Body, MaxResponseBytes+1))
	if err != nil {
		return Result{StatusCode: response.StatusCode}, transportError(err)
	}
	if len(body) > MaxResponseBytes {
		return Result{StatusCode: response.StatusCode}, fmt.Errorf("Respons inquiry HTTP %d melebihi batas 1 MiB; tidak ditampilkan sebagian. Gunakan Copy as cURL untuk pemeriksaan manual.", response.StatusCode)
	}
	return Result{StatusCode: response.StatusCode, Body: string(body)}, nil
}

func transportError(err error) error {
	var network net.Error
	if errors.Is(err, context.DeadlineExceeded) || errors.As(err, &network) && network.Timeout() {
		return errors.New("Inquiry melewati batas waktu 20 detik. Hasil inquiry belum diketahui; tidak ada retry otomatis.")
	}
	if errors.Is(err, context.Canceled) {
		return errors.New("Inquiry dibatalkan. Hasil inquiry belum diketahui; tidak ada retry otomatis.")
	}
	return errors.New("Permintaan inquiry gagal. Periksa jaringan/VPN, firewall, atau proxy. Hasil inquiry belum diketahui; tidak ada retry otomatis.")
}
