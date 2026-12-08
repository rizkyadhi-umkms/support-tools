package main

import (
	"context"
	"errors"
	"strings"
	"sync"
	"testing"
	"time"

	"github.com/wailsapp/wails/v2/pkg/runtime"

	"support-tools/nobu-inquiry/inquiry"
)

const appTestUUID = "8f4125d76a1048a2b5e68b50dbf97123"
const appTestDashedUUID = "8F4125D7-6A10-48A2-B5E6-8B50DBF97123"

// Synthetic account data; every client and native action is replaced before use.
const appTestNetwork = `{
    "responseCode":"2003600",
    "responseMessage":"Successful",
    "originalPartnerReferenceNo":"8F4125D7-6A10-48A2-B5E6-8B50DBF97123",
    "serviceCode":"36",
    "amount":{"value":"25000.00","currency":"IDR"},
    "beneficiaryAccountNo":"****1234",
    "beneficiaryBankCode":"BM*****A",
    "sourceAccountNo":"10********6",
    "latestTransactionStatus":"00",
    "transactionStatusDesc":"Success",
    "referenceNumber":"SYNTHETIC-0001",
    "additionalInfo":{"beneficiaryAccountName":"SYNTHETIC BENEFICIARY","referenceNo":"SYNTHETIC-REF","precise":12345678901234567890.123456789},
    "unknownField":{"message":"unchanged < & >", "zero":0.0000}
}`

type appTestClient func(context.Context, string) (inquiry.Result, error)

func (f appTestClient) Inquire(ctx context.Context, uuid string) (inquiry.Result, error) {
	return f(ctx, uuid)
}

func appTestResult() inquiry.Result {
	return inquiry.Result{StatusCode: 200, Body: `{"stat_code":200,"data":{"transaction_id":"` + appTestUUID + `","network_data":` + appTestNetwork + `}}`}
}

func testApp() *App {
	a := NewApp()
	a.client = appTestClient(func(context.Context, string) (inquiry.Result, error) {
		return appTestResult(), nil
	})
	a.send = func(context.Context, *inquiry.Callback) (inquiry.Result, error) {
		return inquiry.Result{}, errors.New("unexpected callback attempt")
	}
	a.confirm = func(context.Context, string) (bool, error) { return false, nil }
	a.copyText = func(context.Context, string) error { return errors.New("unexpected clipboard action") }
	a.minimise = func(context.Context) {}
	a.toggleMaximise = func(context.Context) {}
	a.closeWindow = func(context.Context) {}
	return a
}

func eligibleView(t *testing.T, a *App) InquiryView {
	t.Helper()
	view, err := a.Inquire(appTestUUID)
	if err != nil {
		t.Fatal(err)
	}
	if view.CallbackToken == "" || view.GateError != "" {
		t.Fatalf("successful inquiry not eligible: %+v", view)
	}
	return view
}

func awaitAppSignal(t *testing.T, signal <-chan struct{}) {
	t.Helper()
	select {
	case <-signal:
	case <-time.After(2 * time.Second):
		t.Fatal("app operation did not reach expected state")
	}
}

func TestDescribeNormalizesWithoutRequest(t *testing.T) {
	a := testApp()
	a.client = appTestClient(func(context.Context, string) (inquiry.Result, error) {
		t.Fatal("Describe must not inquire")
		return inquiry.Result{}, nil
	})
	view, err := a.Describe(" \t" + appTestDashedUUID + "\n")
	if err != nil {
		t.Fatal(err)
	}
	if view.UUID != appTestUUID || view.URL != inquiry.BaseURL+strings.ToLower(appTestDashedUUID) {
		t.Fatalf("incorrect normalized description: %+v", view)
	}
	curl, err := inquiry.Curl(appTestUUID)
	if err != nil {
		t.Fatal(err)
	}
	if view.Curl != curl {
		t.Fatalf("incorrect cURL: %s", view.Curl)
	}
	if _, err := a.Describe("not-a-uuid"); err == nil {
		t.Fatal("invalid UUID accepted")
	}
}

func TestInquiryUsesPreparedSnapshotAndHTTPDisplay(t *testing.T) {
	a := testApp()
	result := appTestResult()
	a.client = appTestClient(func(_ context.Context, uuid string) (inquiry.Result, error) {
		if uuid != appTestUUID {
			t.Fatalf("non-normalized UUID sent: %q", uuid)
		}
		return result, nil
	})
	view, err := a.Inquire(appTestDashedUUID)
	if err != nil {
		t.Fatal(err)
	}
	expected, err := inquiry.PrepareCallback(appTestUUID, result)
	if err != nil {
		t.Fatal(err)
	}
	if view.Status != 200 || view.Body != result.Display() || view.Payload != expected.Preview() || view.UUID != appTestUUID {
		t.Fatalf("inquiry display or snapshot changed: %+v", view)
	}
	if view.URL != inquiry.BaseURL+strings.ToLower(appTestDashedUUID) || view.CallbackToken == "" || view.GateError != "" {
		t.Fatalf("incorrect inquiry metadata: %+v", view)
	}

	// Changing the source result cannot change the callback already prepared.
	result.Body = "changed after inquiry"
	a.confirm = func(_ context.Context, message string) (bool, error) {
		if !strings.Contains(message, appTestUUID) || !strings.Contains(message, inquiry.CallbackURL) {
			t.Fatalf("confirmation omits transaction or destination: %s", message)
		}
		return true, nil
	}
	a.send = func(_ context.Context, callback *inquiry.Callback) (inquiry.Result, error) {
		if callback.Preview() != expected.Preview() {
			t.Fatal("callback did not use immutable inquiry snapshot")
		}
		return inquiry.Result{StatusCode: 202, Body: `{"accepted":true}`}, nil
	}
	response, err := a.SendCallback(view.CallbackToken)
	if err != nil {
		t.Fatal(err)
	}
	if response.Status != 202 || response.Body != (inquiry.Result{StatusCode: 202, Body: `{"accepted":true}`}).Display() || response.Cancelled {
		t.Fatalf("incorrect callback response: %+v", response)
	}
}

func TestInquiryReusesCallbackGate(t *testing.T) {
	valid := appTestResult()
	cases := map[string]inquiry.Result{
		"HTTP failure": {StatusCode: 503, Body: valid.Body},
		"invalid JSON": {StatusCode: 200, Body: "not JSON"},
		"stat code":    {StatusCode: 200, Body: strings.Replace(valid.Body, `"stat_code":200`, `"stat_code":400`, 1)},
		"not success":  {StatusCode: 200, Body: strings.Replace(valid.Body, `"latestTransactionStatus":"00"`, `"latestTransactionStatus":"03"`, 1)},
		"wrong UUID":   {StatusCode: 200, Body: strings.Replace(valid.Body, `"transaction_id":"`+appTestUUID+`"`, `"transaction_id":"00000000000000000000000000000000"`, 1)},
	}
	for name, result := range cases {
		t.Run(name, func(t *testing.T) {
			a := testApp()
			old := eligibleView(t, a)
			a.client = appTestClient(func(context.Context, string) (inquiry.Result, error) { return result, nil })
			view, err := a.Inquire(appTestUUID)
			if err != nil {
				t.Fatal(err)
			}
			_, gateErr := inquiry.PrepareCallback(appTestUUID, result)
			if gateErr == nil {
				t.Fatal("fixture unexpectedly passes gate")
			}
			if view.GateError != gateErr.Error() || view.CallbackToken != "" || view.Payload != "" || view.Body != result.Display() || view.Status != result.StatusCode {
				t.Fatalf("gate did not preserve display and deny callback: %+v", view)
			}
			if _, err := a.SendCallback(old.CallbackToken); err == nil {
				t.Fatal("failed gate left old callback eligible")
			}
		})
	}
}

func TestInquiryFailuresInvalidatePreviousCallback(t *testing.T) {
	transportErr := errors.New("mock transport failure")
	for _, invalidUUID := range []bool{false, true} {
		t.Run(map[bool]string{false: "transport", true: "invalid UUID"}[invalidUUID], func(t *testing.T) {
			a := testApp()
			old := eligibleView(t, a)
			calls := 0
			a.client = appTestClient(func(context.Context, string) (inquiry.Result, error) {
				calls++
				return inquiry.Result{}, transportErr
			})
			uuid := appTestUUID
			if invalidUUID {
				uuid = "invalid"
			}
			view, err := a.Inquire(uuid)
			if err == nil || view != (InquiryView{}) {
				t.Fatalf("failed inquiry returned successful view: %+v, %v", view, err)
			}
			if invalidUUID && calls != 0 || !invalidUUID && (calls != 1 || !errors.Is(err, transportErr)) {
				t.Fatalf("incorrect failure path: calls=%d err=%v", calls, err)
			}
			if _, err := a.SendCallback(old.CallbackToken); err == nil {
				t.Fatal("failed inquiry retained previous callback")
			}
			if a.beforeClose(context.Background()) {
				t.Fatal("failed inquiry left app busy")
			}
		})
	}
}

func TestCallbackTokenMismatchAndReset(t *testing.T) {
	a := testApp()
	first := eligibleView(t, a)
	second := eligibleView(t, a)
	if first.CallbackToken == second.CallbackToken {
		t.Fatal("separate snapshots reused a token")
	}
	confirmations := 0
	a.confirm = func(context.Context, string) (bool, error) { confirmations++; return false, nil }
	for _, token := range []string{"", "untrusted token", first.CallbackToken} {
		if _, err := a.SendCallback(token); err == nil {
			t.Fatalf("invalid token accepted: %q", token)
		}
	}
	if confirmations != 0 {
		t.Fatal("invalid token opened confirmation")
	}
	view, err := a.SendCallback(second.CallbackToken)
	if err != nil || !view.Cancelled {
		t.Fatalf("mismatch invalidated matching snapshot: %+v, %v", view, err)
	}
	if err := a.Reset(); err != nil {
		t.Fatal(err)
	}
	if _, err := a.SendCallback(second.CallbackToken); err == nil {
		t.Fatal("Reset retained callback")
	}
}

func TestCallbackCancellationRetainsEligibleSnapshot(t *testing.T) {
	a := testApp()
	view := eligibleView(t, a)
	attempts := 0
	a.send = func(context.Context, *inquiry.Callback) (inquiry.Result, error) {
		attempts++
		return inquiry.Result{StatusCode: 200, Body: "sent"}, nil
	}
	for range 2 {
		response, err := a.SendCallback(view.CallbackToken)
		if err != nil || response != (ResponseView{Cancelled: true}) {
			t.Fatalf("cancel did not remain a non-attempt: %+v, %v", response, err)
		}
	}
	if attempts != 0 {
		t.Fatal("cancel sent callback")
	}
	dialogErr := errors.New("mock dialog failure")
	a.confirm = func(context.Context, string) (bool, error) { return true, dialogErr }
	if _, err := a.SendCallback(view.CallbackToken); !errors.Is(err, dialogErr) {
		t.Fatalf("dialog error lost: %v", err)
	}
	if attempts != 0 {
		t.Fatal("dialog error sent callback")
	}
	a.confirm = func(context.Context, string) (bool, error) { return true, nil }
	if _, err := a.SendCallback(view.CallbackToken); err != nil {
		t.Fatal(err)
	}
	if attempts != 1 {
		t.Fatalf("confirmed snapshot attempts=%d", attempts)
	}
}

func TestCallbackEveryAttemptConsumesToken(t *testing.T) {
	transportErr := errors.New("mock callback transport failure; result unknown")
	for _, tc := range []struct {
		name   string
		result inquiry.Result
		err    error
	}{
		{name: "success", result: inquiry.Result{StatusCode: 200, Body: "ok"}},
		{name: "HTTP failure", result: inquiry.Result{StatusCode: 500, Body: "failed"}},
		{name: "network failure", err: transportErr},
	} {
		t.Run(tc.name, func(t *testing.T) {
			a := testApp()
			view := eligibleView(t, a)
			attempts, confirmations := 0, 0
			a.confirm = func(context.Context, string) (bool, error) { confirmations++; return true, nil }
			a.send = func(context.Context, *inquiry.Callback) (inquiry.Result, error) {
				attempts++
				return tc.result, tc.err
			}
			response, err := a.SendCallback(view.CallbackToken)
			if tc.err != nil {
				if !errors.Is(err, tc.err) || response != (ResponseView{}) {
					t.Fatalf("transport error became response: %+v, %v", response, err)
				}
			} else if err != nil || response.Status != tc.result.StatusCode || response.Body != tc.result.Display() || response.Cancelled {
				t.Fatalf("HTTP response changed: %+v, %v", response, err)
			}
			if _, err := a.SendCallback(view.CallbackToken); err == nil {
				t.Fatal("callback attempt could be retried")
			}
			if attempts != 1 || confirmations != 1 || a.beforeClose(context.Background()) {
				t.Fatalf("attempt lifecycle incorrect: sends=%d dialogs=%d", attempts, confirmations)
			}
		})
	}
}

func TestInquiryBusyBlocksStateChangesAndClose(t *testing.T) {
	a := testApp()
	old := eligibleView(t, a)
	entered, release, done := make(chan struct{}), make(chan struct{}), make(chan struct{})
	var once sync.Once
	t.Cleanup(func() { once.Do(func() { close(release) }) })
	a.client = appTestClient(func(context.Context, string) (inquiry.Result, error) {
		close(entered)
		<-release
		return appTestResult(), nil
	})
	var next InquiryView
	var requestErr error
	go func() {
		defer close(done)
		next, requestErr = a.Inquire(appTestUUID)
	}()
	awaitAppSignal(t, entered)
	assertAppBusy(t, a, old.CallbackToken)
	once.Do(func() { close(release) })
	awaitAppSignal(t, done)
	if requestErr != nil || next.CallbackToken == "" {
		t.Fatalf("inquiry failed after busy state: %+v, %v", next, requestErr)
	}
	if a.beforeClose(context.Background()) {
		t.Fatal("completed inquiry left app busy")
	}
	if _, err := a.SendCallback(old.CallbackToken); err == nil {
		t.Fatal("old callback survived inquiry")
	}
}

func TestCallbackBusyCoversDialogAndRequest(t *testing.T) {
	a := testApp()
	view := eligibleView(t, a)
	dialogEntered, dialogRelease := make(chan struct{}), make(chan struct{})
	sendEntered, sendRelease, done := make(chan struct{}), make(chan struct{}), make(chan struct{})
	var dialogOnce, sendOnce sync.Once
	t.Cleanup(func() {
		dialogOnce.Do(func() { close(dialogRelease) })
		sendOnce.Do(func() { close(sendRelease) })
	})
	a.confirm = func(context.Context, string) (bool, error) {
		close(dialogEntered)
		<-dialogRelease
		return true, nil
	}
	a.send = func(context.Context, *inquiry.Callback) (inquiry.Result, error) {
		close(sendEntered)
		<-sendRelease
		return inquiry.Result{StatusCode: 200, Body: "ok"}, nil
	}
	var sendErr error
	go func() {
		defer close(done)
		_, sendErr = a.SendCallback(view.CallbackToken)
	}()
	awaitAppSignal(t, dialogEntered)
	assertAppBusy(t, a, view.CallbackToken)
	dialogOnce.Do(func() { close(dialogRelease) })
	awaitAppSignal(t, sendEntered)
	assertAppBusy(t, a, view.CallbackToken)
	sendOnce.Do(func() { close(sendRelease) })
	awaitAppSignal(t, done)
	if sendErr != nil {
		t.Fatal(sendErr)
	}
	if a.beforeClose(context.Background()) {
		t.Fatal("completed callback left app busy")
	}
	if _, err := a.SendCallback(view.CallbackToken); err == nil {
		t.Fatal("completed callback remained eligible")
	}
}

func assertAppBusy(t *testing.T, a *App, token string) {
	t.Helper()
	if !a.beforeClose(context.Background()) {
		t.Fatal("busy app permitted closing")
	}
	closed := false
	a.closeWindow = func(context.Context) { closed = true }
	a.Close()
	if closed {
		t.Fatal("Close bypassed busy guard")
	}
	if err := a.Reset(); err == nil {
		t.Fatal("Reset accepted while busy")
	}
	if _, err := a.Inquire(appTestUUID); err == nil {
		t.Fatal("parallel inquiry accepted")
	}
	if _, err := a.SendCallback(token); err == nil {
		t.Fatal("parallel callback accepted")
	}
}

func TestNativeActionsUseStartupContextAndPropagateClipboardError(t *testing.T) {
	a := testApp()
	type contextKey struct{}
	ctx := context.WithValue(context.Background(), contextKey{}, "runtime")
	a.startup(ctx)
	clipboardErr := errors.New("mock clipboard failure")
	a.copyText = func(got context.Context, text string) error {
		if got != ctx || text != "copy this exact text\r\n" {
			t.Fatal("clipboard context or content changed")
		}
		return clipboardErr
	}
	if err := a.CopyText("copy this exact text\r\n"); !errors.Is(err, clipboardErr) {
		t.Fatalf("clipboard error lost: %v", err)
	}
	var actions []string
	a.minimise = func(got context.Context) {
		if got != ctx {
			t.Fatal("minimise context changed")
		}
		actions = append(actions, "minimise")
	}
	a.toggleMaximise = func(got context.Context) {
		if got != ctx {
			t.Fatal("maximise context changed")
		}
		actions = append(actions, "maximise")
	}
	a.closeWindow = func(got context.Context) {
		if got != ctx {
			t.Fatal("close context changed")
		}
		actions = append(actions, "close")
	}
	a.Minimise()
	a.ToggleMaximise()
	a.Close()
	if strings.Join(actions, ",") != "minimise,maximise,close" {
		t.Fatalf("native actions missing: %v", actions)
	}
}

func TestNativeConfirmationDefaultsToNoAndRequiresExactYes(t *testing.T) {
	for _, answer := range []string{"Yes", "No", "Cancel", "", "Error", "yes"} {
		t.Run("answer="+answer, func(t *testing.T) {
			confirmed, err := showCallbackConfirmation(context.Background(), "Confirm this snapshot", func(_ context.Context, options runtime.MessageDialogOptions) (string, error) {
				if options.Type != runtime.QuestionDialog || options.DefaultButton != "No" || options.CancelButton != "No" {
					t.Fatalf("native confirmation does not default to declining: %+v", options)
				}
				if options.Message != "Confirm this snapshot" || strings.Join(options.Buttons, ",") != "Yes,No" {
					t.Fatalf("native confirmation content changed: %+v", options)
				}
				return answer, nil
			})
			if err != nil || confirmed != (answer == "Yes") {
				t.Fatalf("native response %q confirmed=%v err=%v", answer, confirmed, err)
			}
		})
	}
}

func TestKnownHTTPStatusPreservedOnReadErrors(t *testing.T) {
	readErr := errors.New("mock body read failure; result unknown")
	a := testApp()
	a.client = appTestClient(func(context.Context, string) (inquiry.Result, error) {
		return inquiry.Result{StatusCode: 502}, readErr
	})
	if _, err := a.Inquire(appTestUUID); !errors.Is(err, readErr) || !strings.Contains(err.Error(), "HTTP 502") {
		t.Fatalf("inquiry lost known HTTP status or read error: %v", err)
	}
	a.client = appTestClient(func(context.Context, string) (inquiry.Result, error) { return appTestResult(), nil })
	view := eligibleView(t, a)
	a.confirm = func(_ context.Context, message string) (bool, error) {
		if !strings.Contains(message, "25000.00 IDR") || !strings.Contains(message, "00 / Success") {
			t.Fatalf("confirmation omits immutable amount/status: %s", message)
		}
		return true, nil
	}
	a.send = func(context.Context, *inquiry.Callback) (inquiry.Result, error) {
		return inquiry.Result{StatusCode: 503}, readErr
	}
	if _, err := a.SendCallback(view.CallbackToken); !errors.Is(err, readErr) || !strings.Contains(err.Error(), "HTTP 503") {
		t.Fatalf("callback lost known HTTP status or read error: %v", err)
	}
	if _, err := a.SendCallback(view.CallbackToken); err == nil {
		t.Fatal("read failure made callback retryable")
	}
}

func TestFailedCallbackRequiresCSNobuAndFinalConfirmation(t *testing.T) {
	const network = `{"responseCode":"2003600","responseMessage":"Request has been processed successfully","originalPartnerReferenceNo":"8f4125d76a1048a2b5e68b50dbf97123","serviceCode":"36","amount":{"currency":"IDR","value":"0.00"},"latestTransactionStatus":"06","transactionStatusDesc":"Failed"}`
	dialogErr := errors.New("mock failed dialog")
	for _, tc := range []struct {
		name     string
		answers  []bool
		errorAt  int
		wantSent bool
	}{
		{name: "CS not confirmed", answers: []bool{false}},
		{name: "final declined", answers: []bool{true, false}},
		{name: "both confirmed", answers: []bool{true, true}, wantSent: true},
		{name: "CS dialog error", answers: []bool{true}, errorAt: 1},
		{name: "final dialog error", answers: []bool{true, true}, errorAt: 2},
	} {
		t.Run(tc.name, func(t *testing.T) {
			a := testApp()
			a.client = appTestClient(func(context.Context, string) (inquiry.Result, error) {
				return inquiry.Result{StatusCode: 200, Body: `{"stat_code":200,"data":{"transaction_id":"` + appTestUUID + `","status":"failed","is_paid":false,"network_data":` + network + `}}`}, nil
			})
			view := eligibleView(t, a)
			sends, dialogs := 0, 0
			a.confirm = func(_ context.Context, message string) (bool, error) {
				dialogs++
				if dialogs > len(tc.answers) {
					t.Fatal("unexpected confirmation")
				}
				if !strings.Contains(message, appTestUUID) || !strings.Contains(message, "0.00 IDR") || !strings.Contains(message, "06 / Failed") {
					t.Fatalf("missing failed snapshot details: %s", message)
				}
				if dialogs == 1 && (!strings.Contains(message, "CS Nobu") || !strings.Contains(message, "benar-benar FAILED") || !strings.Contains(message, "pilih No")) {
					t.Fatalf("missing CS Nobu warning: %s", message)
				}
				if dialogs == 2 && !strings.Contains(message, inquiry.CallbackURL) {
					t.Fatal("final confirmation missing endpoint")
				}
				if dialogs == tc.errorAt {
					return true, dialogErr
				}
				return tc.answers[dialogs-1], nil
			}
			a.send = func(_ context.Context, callback *inquiry.Callback) (inquiry.Result, error) {
				sends++
				if dialogs != 2 || callback.Preview() != view.Payload {
					t.Fatal("sent before both confirmations or mutated payload")
				}
				return inquiry.Result{StatusCode: 200, Body: "mock accepted"}, nil
			}
			response, err := a.SendCallback(view.CallbackToken)
			if dialogs != len(tc.answers) {
				t.Fatalf("dialogs=%d want=%d", dialogs, len(tc.answers))
			}
			if tc.errorAt != 0 {
				if !errors.Is(err, dialogErr) {
					t.Fatalf("dialog error lost: %v", err)
				}
			} else if err != nil || response.Cancelled == tc.wantSent {
				t.Fatalf("unexpected confirmation result: %+v %v", response, err)
			}
			if tc.wantSent {
				if sends != 1 {
					t.Fatalf("sends=%d", sends)
				}
				if _, err := a.SendCallback(view.CallbackToken); err == nil {
					t.Fatal("failed callback resent")
				}
			} else {
				if sends != 0 || a.prepared == nil {
					t.Fatal("cancel/error sent or consumed callback")
				}
			}
		})
	}
}
