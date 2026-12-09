package main

import (
	"context"
	"crypto/rand"
	"encoding/hex"
	"encoding/json"
	"errors"
	"fmt"
	"strings"
	"sync"

	"github.com/wailsapp/wails/v2/pkg/runtime"

	"support-tools/nobu-inquiry/inquiry"
)

type Description struct {
	UUID string `json:"uuid"`
	URL  string `json:"url"`
	Curl string `json:"curl"`
}

type InquiryView struct {
	UUID          string `json:"uuid"`
	URL           string `json:"url"`
	Status        int    `json:"status"`
	Body          string `json:"body"`
	Payload       string `json:"payload"`
	CallbackToken string `json:"callbackToken"`
	GateError     string `json:"gateError"`
}

type ResponseView struct {
	Status    int    `json:"status"`
	Body      string `json:"body"`
	Cancelled bool   `json:"cancelled"`
}

type inquiryClient interface {
	Inquire(context.Context, string) (inquiry.Result, error)
}

type preparedCallback struct {
	token    string
	uuid     string
	callback *inquiry.Callback
}

// App exposes only fixed inquiry and single-use, natively confirmed callback actions.
type App struct {
	mu       sync.Mutex
	ctx      context.Context
	busy     bool
	prepared *preparedCallback

	client         inquiryClient
	send           func(context.Context, *inquiry.Callback) (inquiry.Result, error)
	confirm        func(context.Context, string) (bool, error)
	copyText       func(context.Context, string) error
	minimise       func(context.Context)
	toggleMaximise func(context.Context)
	closeWindow    func(context.Context)
}

func NewApp() *App {
	client := inquiry.NewClient()
	return &App{
		ctx:    context.Background(),
		client: client,
		send: func(ctx context.Context, callback *inquiry.Callback) (inquiry.Result, error) {
			return callback.Send(ctx, client)
		},
		confirm:        confirmCallback,
		copyText:       runtime.ClipboardSetText,
		minimise:       runtime.WindowMinimise,
		toggleMaximise: runtime.WindowToggleMaximise,
		closeWindow:    runtime.Quit,
	}
}

func confirmCallback(ctx context.Context, message string) (bool, error) {
	return showCallbackConfirmation(ctx, message, runtime.MessageDialog)
}

func showCallbackConfirmation(ctx context.Context, message string, dialog func(context.Context, runtime.MessageDialogOptions) (string, error)) (bool, error) {
	// Windows maps QuestionDialog to Yes/No and only recognises No as the safe default.
	answer, err := dialog(ctx, runtime.MessageDialogOptions{
		Type:          runtime.QuestionDialog,
		Title:         "Konfirmasi callback",
		Message:       message,
		Buttons:       []string{"Yes", "No"},
		DefaultButton: "No",
		CancelButton:  "No",
	})
	return answer == "Yes", err
}

func (a *App) startup(ctx context.Context) {
	a.mu.Lock()
	a.ctx = ctx
	a.mu.Unlock()
}

func (a *App) beforeClose(context.Context) bool {
	a.mu.Lock()
	defer a.mu.Unlock()
	return a.busy
}

func (a *App) Describe(uuid string) (Description, error) {
	normalized, err := inquiry.NormalizeUUID(uuid)
	if err != nil {
		return Description{}, err
	}
	url, err := inquiry.URL(normalized)
	if err != nil {
		return Description{}, err
	}
	curl, err := inquiry.Curl(normalized)
	if err != nil {
		return Description{}, err
	}
	return Description{UUID: normalized, URL: url, Curl: curl}, nil
}

func (a *App) Inquire(uuid string) (InquiryView, error) {
	a.mu.Lock()
	if a.busy {
		a.mu.Unlock()
		return InquiryView{}, errors.New("Operasi sedang berjalan. Tunggu sampai selesai.")
	}
	a.busy = true
	a.prepared = nil
	ctx := a.ctx
	a.mu.Unlock()
	defer a.finish()

	description, err := a.Describe(uuid)
	if err != nil {
		return InquiryView{}, err
	}
	result, err := a.client.Inquire(ctx, description.UUID)
	if err != nil {
		if result.StatusCode > 0 {
			return InquiryView{}, fmt.Errorf("HTTP %d: %w", result.StatusCode, err)
		}
		return InquiryView{}, err
	}
	view := InquiryView{
		UUID: description.UUID, URL: description.URL,
		Status: result.StatusCode, Body: result.Display(),
	}
	callback, err := inquiry.PrepareCallback(description.UUID, result)
	if err != nil {
		view.GateError = err.Error()
		return view, nil
	}
	var random [32]byte
	if _, err := rand.Read(random[:]); err != nil {
		return InquiryView{}, fmt.Errorf("Gagal menyiapkan token callback: %w", err)
	}
	view.Payload = callback.Preview()
	view.CallbackToken = hex.EncodeToString(random[:])
	a.mu.Lock()
	a.prepared = &preparedCallback{token: view.CallbackToken, uuid: description.UUID, callback: callback}
	a.mu.Unlock()
	return view, nil
}

func (a *App) Reset() error {
	a.mu.Lock()
	defer a.mu.Unlock()
	if a.busy {
		return errors.New("Operasi sedang berjalan. Tunggu sampai selesai.")
	}
	a.prepared = nil
	return nil
}

func (a *App) SendCallback(token string) (ResponseView, error) {
	a.mu.Lock()
	if a.busy {
		a.mu.Unlock()
		return ResponseView{}, errors.New("Operasi sedang berjalan. Tunggu sampai selesai.")
	}
	if a.prepared == nil || token == "" || token != a.prepared.token {
		a.mu.Unlock()
		return ResponseView{}, errors.New("Callback tidak tersedia atau sudah kedaluwarsa. Lakukan inquiry baru.")
	}
	a.busy = true
	prepared, ctx := a.prepared, a.ctx
	a.mu.Unlock()
	defer a.finish()
	summary, failed := callbackSummary(prepared.callback)
	if failed {
		confirmed, err := a.confirm(ctx, fmt.Sprintf(
			"PERINGATAN: CALLBACK FAILED\n\nUUID: %s\n%s\n\nApakah Anda sudah double check dengan CS Nobu dan memastikan transaksi ini benar-benar FAILED, bukan pending atau sukses?\n\nPilih Yes hanya jika CS Nobu sudah mengonfirmasi transaksi benar-benar gagal. Jika belum yakin, pilih No. Tidak ada callback dikirim sebelum seluruh konfirmasi disetujui.",
			prepared.uuid, summary,
		))
		if err != nil {
			return ResponseView{}, err
		}
		if !confirmed {
			return ResponseView{Cancelled: true}, nil
		}
	}

	confirmed, err := a.confirm(ctx, fmt.Sprintf(
		"Kirim callback untuk UUID %s ke %s?\n\n%s\n\nHanya satu percobaan. Tidak ada retry otomatis, termasuk jika respons gagal atau hasil belum diketahui.",
		prepared.uuid, inquiry.CallbackURL, summary,
	))
	if err != nil {
		return ResponseView{}, err
	}
	if !confirmed {
		return ResponseView{Cancelled: true}, nil
	}

	// Invalidate before the attempt. No failure may make this snapshot eligible again.
	a.mu.Lock()
	a.prepared = nil
	a.mu.Unlock()
	result, err := a.send(ctx, prepared.callback)
	if err != nil {
		if result.StatusCode > 0 {
			return ResponseView{}, fmt.Errorf("HTTP %d: %w", result.StatusCode, err)
		}
		return ResponseView{}, err
	}
	return ResponseView{Status: result.StatusCode, Body: result.Display()}, nil
}

func (a *App) finish() {
	a.mu.Lock()
	a.busy = false
	a.mu.Unlock()
}

func (a *App) runtimeContext() context.Context {
	a.mu.Lock()
	defer a.mu.Unlock()
	return a.ctx
}

func (a *App) CopyText(text string) error {
	return a.copyText(a.runtimeContext(), text)
}

func (a *App) Minimise() {
	a.minimise(a.runtimeContext())
}

func (a *App) ToggleMaximise() {
	a.toggleMaximise(a.runtimeContext())
}

func (a *App) Close() {
	if !a.beforeClose(a.runtimeContext()) {
		a.closeWindow(a.runtimeContext())
	}
}

func callbackSummary(callback *inquiry.Callback) (string, bool) {
	// PrepareCallback already validated these fields; decode only the immutable preview.
	var snapshot struct {
		Amount struct {
			Value    string `json:"value"`
			Currency string `json:"currency"`
		} `json:"amount"`
		Status      string `json:"latestTransactionStatus"`
		Description string `json:"transactionStatusDesc"`
	}
	_ = json.Unmarshal([]byte(callback.Preview()), &snapshot)
	return fmt.Sprintf("Nominal: %s %s\nStatus: %s / %s", snapshot.Amount.Value, snapshot.Amount.Currency, snapshot.Status, snapshot.Description), strings.TrimSpace(snapshot.Status) == "06"
}
