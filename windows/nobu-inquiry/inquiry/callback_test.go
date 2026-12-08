package inquiry

import (
	"bytes"
	"context"
	"encoding/json"
	"errors"
	"io"
	"net/http"
	"net/http/httptest"
	"reflect"
	"strings"
	"sync"
	"sync/atomic"
	"testing"
	"time"
)

const callbackTestUUID = "8f4125d76a1048a2b5e68b50dbf97123"
const callbackTestReference = "8F4125D7-6A10-48A2-B5E6-8B50DBF97123"
const callbackTestFailedUUID = "4bbbb2e2deba47919327fa9fb76c6ad9"
const callbackTestFailedReference = "4bbbb2e2-deba-4791-9327-fa9fb76c6ad9"

// Synthetic references and masked bank/account values; no production requests.
const callbackTestNetwork = `{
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
    "referenceNumber":"SYNTHETIC-20261207-0001",
    "additionalInfo":{"beneficiaryAccountName":"SYNTHETIC BENEFICIARY","referenceNo":"SYNTHETIC-REF-0001","unknown":[null,true,{"precise":123456789012345678901234567890.123456789}]},
    "unknownField":{"message":"unchanged < & >", "zero":0.0000}
}`

const callbackTestFailedNetwork = `{
    "responseCode":"2003600",
    "responseMessage":"Successful",
    "originalPartnerReferenceNo":"4bbbb2e2deba47919327fa9fb76c6ad9",
    "serviceCode":"36",
    "latestTransactionStatus":"06",
    "transactionStatusDesc":"Failed",
    "amount":{"value":"0.00","currency":"IDR"}
}`

func callbackTestResult() Result {
	return Result{StatusCode: 200, Body: `{"stat_code":200,"data":{"transaction_id":"` + callbackTestUUID + `","network_reference":"` + callbackTestUUID + `","status":"success","is_paid":true,"amount":0,"network_data":` + callbackTestNetwork + `}}`}
}

func callbackTestFailedResult() Result {
	return Result{StatusCode: 200, Body: `{"stat_code":200,"data":{"transaction_id":"` + callbackTestFailedReference + `","status":"failed","is_paid":false,"network_data":` + callbackTestFailedNetwork + `}}`}
}

func callbackTestNetworkField(t *testing.T, result Result, networkBody string, path []string, replacement string) Result {
	t.Helper()
	var network map[string]json.RawMessage
	if err := json.Unmarshal([]byte(networkBody), &network); err != nil {
		t.Fatal(err)
	}
	target := network
	if len(path) == 2 {
		target = nil
		if err := json.Unmarshal(network[path[0]], &target); err != nil {
			t.Fatal(err)
		}
	}
	key := path[len(path)-1]
	if replacement == "missing" {
		delete(target, key)
	} else {
		target[key] = json.RawMessage(replacement)
	}
	if len(path) == 2 {
		encoded, err := json.Marshal(target)
		if err != nil {
			t.Fatal(err)
		}
		network[path[0]] = encoded
	}
	encoded, err := json.Marshal(network)
	if err != nil {
		t.Fatal(err)
	}
	result.Body = strings.Replace(result.Body, networkBody, string(encoded), 1)
	return result
}

func preparedCallback(t *testing.T) *Callback {
	t.Helper()
	callback, err := PrepareCallback(callbackTestUUID, callbackTestResult())
	if err != nil {
		t.Fatal(err)
	}
	return callback
}

func TestPrepareCallbackPreservesNetworkSnapshot(t *testing.T) {
	result := callbackTestResult()
	callback, err := PrepareCallback("  "+callbackTestReference+"  ", result)
	if err != nil {
		t.Fatal(err)
	}
	preview := callback.Preview()
	result.Body = "changed after preparation"
	var want, got bytes.Buffer
	if err := json.Compact(&want, []byte(callbackTestNetwork)); err != nil {
		t.Fatal(err)
	}
	if err := json.Compact(&got, []byte(callback.Preview())); err != nil {
		t.Fatal(err)
	}
	if got.String() != want.String() || callback.Preview() != preview {
		t.Fatalf("preview changed network_data: %s", callback.Preview())
	}
	if !strings.Contains(callback.Preview(), `"value": "25000.00"`) || !strings.Contains(callback.Preview(), callbackTestReference) {
		t.Fatalf("amount/reference changed: %s", callback.Preview())
	}
}

func TestCallbackGate(t *testing.T) {
	base := callbackTestResult()
	cases := []struct {
		name string
		old  string
		new  string
	}{
		{"outer failure", `"stat_code":200`, `"stat_code":500`},
		{"outer missing", `"stat_code":200,`, ``},
		{"outer string code", `"stat_code":200`, `"stat_code":"200"`},
		{"outer status pending", `"status":"success"`, `"status":"pending"`},
		{"outer unpaid", `"is_paid":true`, `"is_paid":false`},
		{"outer invalid paid", `"is_paid":true`, `"is_paid":"true"`},
		{"outer null paid", `"is_paid":true`, `"is_paid":null`},
		{"outer failed status", `"status":"success"`, `"status":"failed"`},
		{"outer null status", `"status":"success"`, `"status":null`},
		{"outer numeric status", `"status":"success"`, `"status":0`},
		{"transaction mismatch", `"transaction_id":"` + callbackTestUUID + `"`, `"transaction_id":"aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa"`},
		{"transaction missing", `"transaction_id":"` + callbackTestUUID + `",`, ``},
		{"transaction null", `"transaction_id":"` + callbackTestUUID + `"`, `"transaction_id":null`},
		{"network reference mismatch", `"network_reference":"` + callbackTestUUID + `"`, `"network_reference":"aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa"`},
		{"partner mismatch", callbackTestReference, `AAAAAAAA-AAAA-AAAA-AAAA-AAAAAAAAAAAA`},
		{"pending", `"latestTransactionStatus":"00"`, `"latestTransactionStatus":"03"`},
		{"pending description", `"transactionStatusDesc":"Success"`, `"transactionStatusDesc":"Pending"`},
		{"success code failed description", `"transactionStatusDesc":"Success"`, `"transactionStatusDesc":"Failed"`},
		{"failed code success description", `"latestTransactionStatus":"00"`, `"latestTransactionStatus":"06"`},
		{"failure code", `"responseCode":"2003600"`, `"responseCode":"5003600"`},
		{"numeric response code", `"responseCode":"2003600"`, `"responseCode":2003600`},
		{"null network", `"network_data":` + callbackTestNetwork, `"network_data":null`},
		{"array network", `"network_data":` + callbackTestNetwork, `"network_data":[]`},
		{"null additional info", `"additionalInfo":{"beneficiaryAccountName":"SYNTHETIC BENEFICIARY","referenceNo":"SYNTHETIC-REF-0001","unknown":[null,true,{"precise":123456789012345678901234567890.123456789}]}`, `"additionalInfo":null`},
		{"array additional info", `"additionalInfo":{"beneficiaryAccountName":"SYNTHETIC BENEFICIARY","referenceNo":"SYNTHETIC-REF-0001","unknown":[null,true,{"precise":123456789012345678901234567890.123456789}]}`, `"additionalInfo":[]`},
		{"missing additional info", `"additionalInfo":{"beneficiaryAccountName":"SYNTHETIC BENEFICIARY","referenceNo":"SYNTHETIC-REF-0001","unknown":[null,true,{"precise":123456789012345678901234567890.123456789}]},`, ``},
		{"negative amount", `"value":"25000.00"`, `"value":"-25000.00"`},
		{"numeric amount", `"value":"25000.00"`, `"value":25000.00`},
		{"exponent amount", `"value":"25000.00"`, `"value":"25e3"`},
		{"spaced amount", `"value":"25000.00"`, `"value":" 25000.00 "`},
		{"null amount", `"amount":{"value":"25000.00","currency":"IDR"}`, `"amount":null`},
		{"missing nested reference", `"referenceNo":"SYNTHETIC-REF-0001",`, ``},
		{"duplicate status", `"latestTransactionStatus":"00"`, `"latestTransactionStatus":"03","latestTransactionStatus":"00"`},
		{"escaped duplicate status", `"latestTransactionStatus":"00"`, `"latestTransactionStatus":"03","latestTransactionStatu\u0073":"00"`},
		{"duplicate outer status", `"stat_code":200`, `"stat_code":500,"stat_code":200`},
		{"duplicate unknown nested", `"zero":0.0000`, `"zero":1,"zero":0.0000`},
	}
	for _, tc := range cases {
		t.Run(tc.name, func(t *testing.T) {
			changed := strings.Replace(base.Body, tc.old, tc.new, 1)
			if changed == base.Body {
				t.Fatal("fixture mutation did not apply")
			}
			if callback, err := PrepareCallback(callbackTestUUID, Result{StatusCode: 200, Body: changed}); err == nil || callback != nil {
				t.Fatalf("invalid inquiry accepted: %v", err)
			}
		})
	}
	for _, status := range []int{0, 201, 202, 204, 302, 400, 401, 404, 500} {
		result := base
		result.StatusCode = status
		if _, err := PrepareCallback(callbackTestUUID, result); err == nil {
			t.Fatalf("HTTP %d accepted", status)
		}
	}
	for _, body := range []string{"", "not JSON", "null", "[]", `{"stat_code":200}`, base.Body + "{}", strings.Repeat(" ", MaxResponseBytes+1)} {
		if _, err := PrepareCallback(callbackTestUUID, Result{StatusCode: 200, Body: body}); err == nil {
			t.Fatalf("invalid JSON accepted: %.100s", body)
		}
	}
	if _, err := PrepareCallback("invalid-uuid", base); err == nil {
		t.Fatal("invalid input UUID accepted")
	}
}

func TestCallbackAllRequiredStrings(t *testing.T) {
	commonPaths := [][]string{
		{"responseCode"}, {"responseMessage"}, {"originalPartnerReferenceNo"}, {"serviceCode"},
		{"latestTransactionStatus"}, {"transactionStatusDesc"},
		{"amount", "value"}, {"amount", "currency"},
	}
	successPaths := append(append([][]string(nil), commonPaths...),
		[]string{"beneficiaryAccountNo"}, []string{"beneficiaryBankCode"}, []string{"sourceAccountNo"},
		[]string{"referenceNumber"}, []string{"additionalInfo", "beneficiaryAccountName"}, []string{"additionalInfo", "referenceNo"})
	for _, fixture := range []struct {
		name    string
		uuid    string
		result  Result
		network string
		paths   [][]string
	}{
		{"success", callbackTestUUID, callbackTestResult(), callbackTestNetwork, successPaths},
		{"failed", callbackTestFailedUUID, callbackTestFailedResult(), callbackTestFailedNetwork, commonPaths},
	} {
		for _, path := range fixture.paths {
			for _, replacement := range []string{"missing", "null", `""`, `"   "`, "123", "true", "{}", "[]"} {
				t.Run(fixture.name+"/"+strings.Join(path, ".")+"/"+replacement, func(t *testing.T) {
					result := callbackTestNetworkField(t, fixture.result, fixture.network, path, replacement)
					if _, err := PrepareCallback(fixture.uuid, result); err == nil {
						t.Fatal("invalid required string accepted")
					}
				})
			}
		}
	}
}

func TestFailedCallbackPreservesSparseSnapshotAndSend(t *testing.T) {
	result := callbackTestFailedResult()
	callback, err := PrepareCallback(callbackTestFailedUUID, result)
	if err != nil {
		t.Fatal(err)
	}
	var want bytes.Buffer
	if err := json.Indent(&want, []byte(callbackTestFailedNetwork), "", "    "); err != nil {
		t.Fatal(err)
	}
	if callback.Preview() != want.String() {
		t.Fatalf("sparse payload changed: %s", callback.Preview())
	}
	result.Body = "changed after preparation"
	calls := 0
	client := fakeClient(func(request *http.Request) (*http.Response, error) {
		calls++
		if request.Method != http.MethodPost || request.URL.String() != CallbackURL {
			t.Fatalf("unexpected destination: %s %s", request.Method, request.URL)
		}
		body, err := io.ReadAll(request.Body)
		if err != nil || string(body) != callbackTestFailedNetwork {
			t.Fatalf("sparse payload changed: %s %v", body, err)
		}
		return response(200, `{"accepted":true}`), nil
	})
	if _, err := callback.Send(context.Background(), client); err != nil {
		t.Fatal(err)
	}
	if _, err := callback.Send(context.Background(), client); err == nil || calls != 1 {
		t.Fatalf("failed callback resent: calls=%d %v", calls, err)
	}
	if callback.Preview() != want.String() {
		t.Fatal("send changed preview")
	}
}

func TestFailedCallbackGate(t *testing.T) {
	base := callbackTestFailedResult()
	for _, tc := range []struct {
		name string
		old  string
		new  string
	}{
		{"outer failure", `"stat_code":200`, `"stat_code":500`},
		{"outer success", `"status":"failed"`, `"status":"success"`},
		{"outer pending", `"status":"failed"`, `"status":"pending"`},
		{"outer null status", `"status":"failed"`, `"status":null`},
		{"outer numeric status", `"status":"failed"`, `"status":0`},
		{"outer boolean status", `"status":"failed"`, `"status":false`},
		{"outer paid", `"is_paid":false`, `"is_paid":true`},
		{"outer string paid", `"is_paid":false`, `"is_paid":"false"`},
		{"outer null paid", `"is_paid":false`, `"is_paid":null`},
		{"outer numeric paid", `"is_paid":false`, `"is_paid":0`},
		{"transaction mismatch", callbackTestFailedReference, `aaaaaaaa-aaaa-aaaa-aaaa-aaaaaaaaaaaa`},
		{"partner mismatch", `"originalPartnerReferenceNo":"` + callbackTestFailedUUID + `"`, `"originalPartnerReferenceNo":"aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa"`},
		{"pending", `"latestTransactionStatus":"06"`, `"latestTransactionStatus":"03"`},
		{"pending description", `"transactionStatusDesc":"Failed"`, `"transactionStatusDesc":"Pending"`},
		{"success code failed description", `"latestTransactionStatus":"06"`, `"latestTransactionStatus":"00"`},
		{"failed code success description", `"transactionStatusDesc":"Failed"`, `"transactionStatusDesc":"Success"`},
		{"failure response code", `"responseCode":"2003600"`, `"responseCode":"5003600"`},
		{"negative amount", `"value":"0.00"`, `"value":"-0.01"`},
		{"exponent amount", `"value":"0.00"`, `"value":"0e0"`},
		{"spaced amount", `"value":"0.00"`, `"value":" 0.00 "`},
		{"null amount", `"amount":{"value":"0.00","currency":"IDR"}`, `"amount":null`},
		{"network reference mismatch", `"status":"failed"`, `"network_reference":"aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa","status":"failed"`},
	} {
		t.Run(tc.name, func(t *testing.T) {
			result := base
			result.Body = strings.Replace(result.Body, tc.old, tc.new, 1)
			if result.Body == base.Body {
				t.Fatal("fixture mutation did not apply")
			}
			if callback, err := PrepareCallback(callbackTestFailedUUID, result); err == nil || callback != nil {
				t.Fatal("invalid failed inquiry accepted")
			}
		})
	}
	result := base
	result.StatusCode = 201
	if _, err := PrepareCallback(callbackTestFailedUUID, result); err == nil {
		t.Fatal("non-200 failed inquiry accepted")
	}
	if _, err := PrepareCallback(callbackTestUUID, base); err == nil {
		t.Fatal("wrong input UUID accepted")
	}
}

func TestFailedCallbackOptionalFields(t *testing.T) {
	for _, key := range []string{"beneficiaryAccountNo", "beneficiaryBankCode", "sourceAccountNo", "referenceNumber"} {
		for _, replacement := range []string{"null", `""`, `"   "`, "123", "true", "{}", "[]"} {
			t.Run(key+"/"+replacement, func(t *testing.T) {
				result := callbackTestNetworkField(t, callbackTestFailedResult(), callbackTestFailedNetwork, []string{key}, replacement)
				if _, err := PrepareCallback(callbackTestFailedUUID, result); err == nil {
					t.Fatal("invalid supplied field accepted")
				}
			})
		}
	}
	for _, replacement := range []string{"null", "[]", `"info"`, "false", "0", "{}", `{"beneficiaryAccountName":"NAME"}`, `{"referenceNo":"REF"}`, `{"beneficiaryAccountName":null,"referenceNo":"REF"}`, `{"beneficiaryAccountName":"NAME","referenceNo":0}`} {
		t.Run("additionalInfo/"+replacement, func(t *testing.T) {
			result := callbackTestNetworkField(t, callbackTestFailedResult(), callbackTestFailedNetwork, []string{"additionalInfo"}, replacement)
			if _, err := PrepareCallback(callbackTestFailedUUID, result); err == nil {
				t.Fatal("invalid supplied additionalInfo accepted")
			}
		})
	}
}

func TestFailedCallbackPreservesFormattingAndExtensions(t *testing.T) {
	for _, outerFields := range []string{`"status":" fAiLeD ","is_paid":false,`, ""} {
		result := callbackTestFailedResult()
		network := strings.Replace(callbackTestFailedNetwork, `"latestTransactionStatus":"06"`, `"latestTransactionStatus":" 06 "`, 1)
		network = strings.Replace(network, `"transactionStatusDesc":"Failed"`, `"transactionStatusDesc":" fAiLeD "`, 1)
		network = strings.Replace(network, `"amount":`, `"beneficiaryAccountNo":"****1234","beneficiaryBankCode":"BM*****A","sourceAccountNo":"10********6","referenceNumber":"SYNTHETIC","additionalInfo":{"beneficiaryAccountName":"NAME","referenceNo":"REF","unknown":[null,true,123456789012345678901234567890.123456789]},"unknownField":{"zero":0.0000},"amount":`, 1)
		result.Body = strings.Replace(result.Body, callbackTestFailedNetwork, network, 1)
		result.Body = strings.Replace(result.Body, `"status":"failed","is_paid":false,`, outerFields, 1)
		callback, err := PrepareCallback(callbackTestFailedUUID, result)
		if err != nil {
			t.Fatal(err)
		}
		var want bytes.Buffer
		if err := json.Indent(&want, []byte(network), "", "    "); err != nil {
			t.Fatal(err)
		}
		if callback.Preview() != want.String() {
			t.Fatalf("failed payload rewritten: %s", callback.Preview())
		}
	}
}

func TestCallbackPreservesComparisonFormattingAndPrecision(t *testing.T) {
	for _, value := range []string{"0", "0.00", "00025000.000000000000000000000000000001", "999999999999999999999999999999999999999999.99"} {
		result := callbackTestResult()
		result.Body = strings.Replace(result.Body, `"value":"25000.00"`, `"value":"`+value+`"`, 1)
		result.Body = strings.Replace(result.Body, `"latestTransactionStatus":"00"`, `"latestTransactionStatus":" 00 "`, 1)
		result.Body = strings.Replace(result.Body, `"transactionStatusDesc":"Success"`, `"transactionStatusDesc":" sUcCeSs "`, 1)
		callback, err := PrepareCallback(callbackTestUUID, result)
		if err != nil {
			t.Fatal(err)
		}
		for _, exact := range []string{`"value": "` + value + `"`, `"latestTransactionStatus": " 00 "`, `"transactionStatusDesc": " sUcCeSs "`, callbackTestReference} {
			if !strings.Contains(callback.Preview(), exact) {
				t.Fatalf("value rewritten: %s", callback.Preview())
			}
		}
	}
}

func TestCallbackSendFixedPOSTOnce(t *testing.T) {
	callback := preparedCallback(t)
	preview := callback.Preview()
	calls := 0
	client := fakeClient(func(request *http.Request) (*http.Response, error) {
		calls++
		if request.Method != http.MethodPost || request.URL.String() != CallbackURL {
			t.Fatalf("unexpected destination: %s %s", request.Method, request.URL)
		}
		wantHeaders := http.Header{"Content-Type": {"application/json"}, "X-Partner-Id": {callbackPartnerID}}
		if !reflect.DeepEqual(request.Header, wantHeaders) {
			t.Fatalf("unexpected headers: %v", request.Header)
		}
		deadline, ok := request.Context().Deadline()
		if !ok || time.Until(deadline) > Timeout || time.Until(deadline) < Timeout-time.Second {
			t.Fatalf("callback deadline not 20 seconds: %v %v", deadline, ok)
		}
		body, err := io.ReadAll(request.Body)
		if err != nil || string(body) != callbackTestNetwork {
			t.Fatalf("payload changed: %s %v", body, err)
		}
		return response(503, "upstream unavailable, not JSON"), nil
	})
	result, err := callback.Send(context.Background(), client)
	if err != nil || result.StatusCode != 503 || result.Body != "upstream unavailable, not JSON" {
		t.Fatalf("response lost: %+v %v", result, err)
	}
	copyOfCallback := *callback
	if _, err := copyOfCallback.Send(context.Background(), client); err == nil || calls != 1 {
		t.Fatalf("copied callback resent: calls=%d %v", calls, err)
	}
	if callback.Preview() != preview {
		t.Fatal("send changed preview")
	}
}

func TestCallbackFailureConsumesAttempt(t *testing.T) {
	for _, failure := range []error{errors.New("mock network failure"), context.DeadlineExceeded, context.Canceled} {
		callback := preparedCallback(t)
		calls := 0
		client := fakeClient(func(*http.Request) (*http.Response, error) {
			calls++
			return nil, failure
		})
		_, err := callback.Send(context.Background(), client)
		assertCallbackUnknown(t, err)
		_, err = callback.Send(context.Background(), client)
		assertCallbackUnknown(t, err)
		if calls != 1 {
			t.Fatalf("failure retried %d times", calls)
		}
	}
	callback := preparedCallback(t)
	if _, err := callback.Send(context.Background(), nil); err == nil {
		t.Fatal("nil client accepted")
	}
	calls := 0
	client := fakeClient(func(*http.Request) (*http.Response, error) { calls++; return response(200, ""), nil })
	if _, err := callback.Send(context.Background(), client); err == nil || calls != 0 {
		t.Fatal("invalid client failure did not consume callback")
	}
}

func assertCallbackUnknown(t *testing.T, err error) {
	t.Helper()
	for _, text := range []string{"callback", "belum diketahui", "tidak ada retry otomatis", "Periksa status", "inquiry baru"} {
		if err == nil || !strings.Contains(err.Error(), text) {
			t.Fatalf("missing uncertain-outcome instruction %q: %v", text, err)
		}
	}
}

func TestCallbackConcurrentSend(t *testing.T) {
	callback := preparedCallback(t)
	copyOfCallback := *callback
	var calls atomic.Int32
	var successes atomic.Int32
	client := fakeClient(func(*http.Request) (*http.Response, error) {
		calls.Add(1)
		return response(200, "accepted"), nil
	})
	var group sync.WaitGroup
	start := make(chan struct{})
	for i := range 32 {
		group.Add(1)
		go func(i int) {
			defer group.Done()
			<-start
			candidate := callback
			if i%2 == 0 {
				candidate = &copyOfCallback
			}
			if _, err := candidate.Send(context.Background(), client); err == nil {
				successes.Add(1)
			}
			if candidate.Preview() != callback.Preview() {
				t.Error("concurrent preview changed")
			}
		}(i)
	}
	close(start)
	group.Wait()
	if calls.Load() != 1 || successes.Load() != 1 {
		t.Fatalf("duplicate sends: calls=%d successes=%d", calls.Load(), successes.Load())
	}
}

func TestCallbackReadFailureAndLimit(t *testing.T) {
	for _, kind := range []string{"read failure", "oversized"} {
		t.Run(kind, func(t *testing.T) {
			callback := preparedCallback(t)
			calls := 0
			client := fakeClient(func(*http.Request) (*http.Response, error) {
				calls++
				r := response(502, strings.Repeat("x", MaxResponseBytes+1))
				if kind == "read failure" {
					r.Body = failingBody{}
				}
				return r, nil
			})
			result, err := callback.Send(context.Background(), client)
			assertCallbackUnknown(t, err)
			if result.StatusCode != 502 || result.Body != "" {
				t.Fatalf("partial response leaked: %+v", result)
			}
			if _, err := callback.Send(context.Background(), client); err == nil || calls != 1 {
				t.Fatal("read failure retried")
			}
		})
	}
	client := fakeClient(func(*http.Request) (*http.Response, error) {
		return response(200, strings.Repeat("x", MaxResponseBytes)), nil
	})
	if result, err := preparedCallback(t).Send(context.Background(), client); err != nil || len(result.Body) != MaxResponseBytes {
		t.Fatalf("exact response limit rejected: %d %v", len(result.Body), err)
	}
}

func callbackLoopbackClient(server *httptest.Server) *Client {
	client := NewClient()
	base := client.http.Transport
	client.http.Transport = roundTripFunc(func(request *http.Request) (*http.Response, error) {
		clone := request.Clone(request.Context())
		url := *request.URL
		clone.URL = &url
		clone.URL.Scheme = "http"
		clone.URL.Host = strings.TrimPrefix(server.URL, "http://")
		return base.RoundTrip(clone)
	})
	return client
}

func TestCallbackNativeRedirectNotFollowed(t *testing.T) {
	var calls atomic.Int32
	server := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, request *http.Request) {
		calls.Add(1)
		w.Header().Set("Location", "/must-not-follow")
		w.WriteHeader(307)
		io.WriteString(w, "redirect response")
	}))
	defer server.Close()
	result, err := preparedCallback(t).Send(context.Background(), callbackLoopbackClient(server))
	if err != nil || calls.Load() != 1 || result.StatusCode != 307 || result.Body != "redirect response" {
		t.Fatalf("redirect followed/lost: %+v %v calls=%d", result, err, calls.Load())
	}
}

func TestCallbackNativeTimeoutIncludesBodyRead(t *testing.T) {
	var calls atomic.Int32
	server := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, request *http.Request) {
		calls.Add(1)
		_, _ = io.Copy(io.Discard, request.Body)
		w.WriteHeader(200)
		w.(http.Flusher).Flush()
		<-request.Context().Done()
	}))
	defer server.Close()
	client := callbackLoopbackClient(server)
	client.http.Timeout = 50 * time.Millisecond
	callback := preparedCallback(t)
	result, err := callback.Send(context.Background(), client)
	assertCallbackUnknown(t, err)
	if result.StatusCode != 200 || result.Body != "" || !strings.Contains(err.Error(), "batas waktu") {
		t.Fatalf("body timeout not reported: %+v %v", result, err)
	}
	if _, err := callback.Send(context.Background(), client); err == nil || calls.Load() != 1 {
		t.Fatal("body timeout retried")
	}
}
