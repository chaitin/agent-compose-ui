package eventhub

import (
	"bufio"
	"context"
	"io"
	"log/slog"
	"net/http"
	"net/http/httptest"
	"strings"
	"sync"
	"testing"
	"time"

	"connectrpc.com/connect"
	agentcomposev2 "github.com/chaitin/agent-compose/proto/agentcompose/v2"
	"github.com/chaitin/agent-compose/proto/agentcompose/v2/agentcomposev2connect"
)

const waitFor = 5 * time.Second

type fakeDaemon struct {
	agentcomposev2connect.UnimplementedEventServiceHandler
	enabled bool
	// offered overrides the event types the daemon reports.
	offered []string
	// script runs once per WatchEvents call, in order; the stream ends when it
	// returns. Calls past the end block until the client goes away.
	script []func(context.Context, *connect.ServerStream[agentcomposev2.WatchEventsResponse]) error

	mu       sync.Mutex
	requests []*agentcomposev2.WatchEventsRequest
}

func (d *fakeDaemon) GetEventStreamCapabilities(context.Context, *connect.Request[agentcomposev2.GetEventStreamCapabilitiesRequest]) (*connect.Response[agentcomposev2.GetEventStreamCapabilitiesResponse], error) {
	offered := d.offered
	if offered == nil {
		offered = []string{"run.status", "run.log", "scheduler.run.status", "sandbox.status", "sandbox.removed"}
	}
	return connect.NewResponse(&agentcomposev2.GetEventStreamCapabilitiesResponse{
		Enabled:          d.enabled,
		EventTypes:       offered,
		HeartbeatSeconds: 15,
	}), nil
}

func (d *fakeDaemon) WatchEvents(ctx context.Context, req *connect.Request[agentcomposev2.WatchEventsRequest], stream *connect.ServerStream[agentcomposev2.WatchEventsResponse]) error {
	d.mu.Lock()
	call := len(d.requests)
	d.requests = append(d.requests, req.Msg)
	d.mu.Unlock()
	if call < len(d.script) {
		return d.script[call](ctx, stream)
	}
	<-ctx.Done()
	return ctx.Err()
}

func (d *fakeDaemon) request(index int) *agentcomposev2.WatchEventsRequest {
	d.mu.Lock()
	defer d.mu.Unlock()
	if index >= len(d.requests) {
		return nil
	}
	return d.requests[index]
}

func newHub(t *testing.T, daemon agentcomposev2connect.EventServiceHandler) *Hub {
	t.Helper()
	mux := http.NewServeMux()
	if daemon != nil {
		mux.Handle(agentcomposev2connect.NewEventServiceHandler(daemon))
	}
	server := httptest.NewServer(mux)
	t.Cleanup(server.Close)
	client := agentcomposev2connect.NewEventServiceClient(server.Client(), server.URL)
	hub := New(client, slog.New(slog.NewTextHandler(io.Discard, nil)), Options{RetryUnavailable: time.Hour, Linger: time.Hour})
	t.Cleanup(hub.Close)
	return hub
}

func next(t *testing.T, messages <-chan Message) Message {
	t.Helper()
	select {
	case message, ok := <-messages:
		if !ok {
			t.Fatal("subscriber closed")
		}
		return message
	case <-time.After(waitFor):
		t.Fatal("no message")
	}
	return Message{}
}

func hello(stream *connect.ServerStream[agentcomposev2.WatchEventsResponse]) error {
	return stream.Send(&agentcomposev2.WatchEventsResponse{
		NextCursor: "c0",
		Control:    &agentcomposev2.StreamControl{Kind: agentcomposev2.StreamControl_KIND_HELLO, HeartbeatSeconds: 15},
	})
}

func TestHubPassesOnWhatChangedWithoutPayloads(t *testing.T) {
	daemon := &fakeDaemon{enabled: true}
	daemon.script = append(daemon.script, func(ctx context.Context, stream *connect.ServerStream[agentcomposev2.WatchEventsResponse]) error {
		if err := hello(stream); err != nil {
			return err
		}
		return stream.Send(&agentcomposev2.WatchEventsResponse{
			NextCursor: "c2",
			Events: []*agentcomposev2.StreamEvent{
				{Type: "run.status", ProjectId: "p1", Payload: &agentcomposev2.StreamEvent_RunStatus{RunStatus: &agentcomposev2.StreamRunStatus{
					Run: &agentcomposev2.RunSummary{RunId: "r1", SandboxId: "s1", AgentName: "a1"},
				}}},
				{Type: "scheduler.run.status", Payload: &agentcomposev2.StreamEvent_SchedulerRunStatus{SchedulerRunStatus: &agentcomposev2.StreamSchedulerRunStatus{
					Run: &agentcomposev2.SchedulerRun{RunId: "sr1", SchedulerId: "sch1", ProjectId: "p2", PayloadJson: `{"secret":true}`, SandboxIds: []string{"s2", ""}},
				}}},
			},
		})
	})
	hub := newHub(t, daemon)
	messages, unsubscribe, ok := hub.Subscribe()
	if !ok {
		t.Fatal("hub closed")
	}
	defer unsubscribe()

	if got := next(t, messages); got.Kind != MessageState || got.Available {
		t.Fatalf("first message = %+v, want unavailable state", got)
	}
	if got := next(t, messages); got.Kind != MessageState || !got.Available {
		t.Fatalf("after HELLO = %+v, want available state", got)
	}
	run := next(t, messages)
	if run.Kind != MessageNotice || run.Notice.Type != "run.status" || run.Notice.RunID != "r1" || run.Notice.ProjectID != "p1" ||
		len(run.Notice.SandboxIDs) != 1 || run.Notice.SandboxIDs[0] != "s1" {
		t.Fatalf("run notice = %+v", run)
	}
	scheduler := next(t, messages)
	if scheduler.Notice.SchedulerRunID != "sr1" || scheduler.Notice.ProjectID != "p2" ||
		len(scheduler.Notice.SandboxIDs) != 1 || scheduler.Notice.SandboxIDs[0] != "s2" {
		t.Fatalf("scheduler notice = %+v", scheduler)
	}

	request := daemon.request(0)
	if request.GetIncludeLogs() {
		t.Fatal("subscription asked for logs")
	}
	for _, name := range request.GetEventTypes() {
		if name == "scheduler.updated" {
			t.Fatal("subscription asked for a type the daemon does not offer")
		}
	}
}

func TestHubResumesFromCursorAndReportsLostEvents(t *testing.T) {
	daemon := &fakeDaemon{enabled: true}
	daemon.script = append(daemon.script,
		func(ctx context.Context, stream *connect.ServerStream[agentcomposev2.WatchEventsResponse]) error {
			if err := hello(stream); err != nil {
				return err
			}
			return stream.Send(&agentcomposev2.WatchEventsResponse{NextCursor: "c7", Events: []*agentcomposev2.StreamEvent{
				{Type: "sandbox.removed", Payload: &agentcomposev2.StreamEvent_SandboxRemoved{SandboxRemoved: &agentcomposev2.StreamSandboxRemoved{SandboxId: "s1"}}},
			}})
		},
		func(ctx context.Context, stream *connect.ServerStream[agentcomposev2.WatchEventsResponse]) error {
			if err := hello(stream); err != nil {
				return err
			}
			if err := stream.Send(&agentcomposev2.WatchEventsResponse{Control: &agentcomposev2.StreamControl{Kind: agentcomposev2.StreamControl_KIND_SYNC_REQUIRED}}); err != nil {
				return err
			}
			<-ctx.Done()
			return nil
		},
	)
	hub := newHub(t, daemon)
	messages, unsubscribe, _ := hub.Subscribe()
	defer unsubscribe()

	var sawResync bool
	deadline := time.After(waitFor)
	for !sawResync {
		select {
		case message := <-messages:
			sawResync = message.Kind == MessageResync
		case <-deadline:
			t.Fatal("no resync after SYNC_REQUIRED")
		}
	}
	if got := daemon.request(1).GetCursor(); got != "c7" {
		t.Fatalf("reconnect cursor = %q, want c7", got)
	}
}

func TestHubClearsCursorOnSyncRequiredWithoutResumePoint(t *testing.T) {
	daemon := &fakeDaemon{enabled: true}
	reconnected := make(chan struct{}, 1)
	daemon.script = append(daemon.script,
		func(ctx context.Context, stream *connect.ServerStream[agentcomposev2.WatchEventsResponse]) error {
			if err := hello(stream); err != nil {
				return err
			}
			return stream.Send(&agentcomposev2.WatchEventsResponse{NextCursor: "c7"})
		},
		func(ctx context.Context, stream *connect.ServerStream[agentcomposev2.WatchEventsResponse]) error {
			if err := hello(stream); err != nil {
				return err
			}
			return stream.Send(&agentcomposev2.WatchEventsResponse{
				Control: &agentcomposev2.StreamControl{Kind: agentcomposev2.StreamControl_KIND_SYNC_REQUIRED},
			})
		},
		func(ctx context.Context, stream *connect.ServerStream[agentcomposev2.WatchEventsResponse]) error {
			reconnected <- struct{}{}
			if err := hello(stream); err != nil {
				return err
			}
			<-ctx.Done()
			return nil
		},
	)
	hub := newHub(t, daemon)
	_, unsubscribe, _ := hub.Subscribe()
	defer unsubscribe()

	select {
	case <-reconnected:
	case <-time.After(waitFor):
		t.Fatal("hub did not reconnect after SYNC_REQUIRED")
	}
	if got := daemon.request(2).GetCursor(); got != "" {
		t.Fatalf("cursor after SYNC_REQUIRED = %q, want empty", got)
	}
}

func TestHubStopsUpstreamAfterDroppingLastSlowSubscriber(t *testing.T) {
	daemon := &fakeDaemon{enabled: true}
	upstreamEnded := make(chan struct{}, 1)
	daemon.script = append(daemon.script, func(ctx context.Context, stream *connect.ServerStream[agentcomposev2.WatchEventsResponse]) error {
		if err := hello(stream); err != nil {
			return err
		}
		for i := 0; i < subscriberBuffer+8; i++ {
			if err := stream.Send(&agentcomposev2.WatchEventsResponse{Events: []*agentcomposev2.StreamEvent{
				{Type: "sandbox.status", Payload: &agentcomposev2.StreamEvent_SandboxStatus{SandboxStatus: &agentcomposev2.StreamSandboxStatus{SandboxId: "s1"}}},
			}}); err != nil {
				return err
			}
		}
		<-ctx.Done()
		upstreamEnded <- struct{}{}
		return ctx.Err()
	})
	mux := http.NewServeMux()
	mux.Handle(agentcomposev2connect.NewEventServiceHandler(daemon))
	server := httptest.NewServer(mux)
	t.Cleanup(server.Close)
	client := agentcomposev2connect.NewEventServiceClient(server.Client(), server.URL)
	hub := New(client, slog.New(slog.NewTextHandler(io.Discard, nil)), Options{
		RetryUnavailable: time.Hour,
		Linger:           50 * time.Millisecond,
	})
	t.Cleanup(hub.Close)

	messages, unsubscribe, ok := hub.Subscribe()
	if !ok {
		t.Fatal("hub closed")
	}
	defer unsubscribe()

	select {
	case <-upstreamEnded:
	case <-time.After(waitFor):
		t.Fatal("upstream subscription stayed open after dropping the last slow subscriber")
	}
	// Drain buffered messages to verify the dropped subscriber channel was closed.
	for range messages {
	}
}

func TestHubStaysUnavailableOnOldDaemons(t *testing.T) {
	for name, daemon := range map[string]agentcomposev2connect.EventServiceHandler{
		"unimplemented": nil,
		"disabled":      &fakeDaemon{enabled: false},
		// Subscribing with no types would select every non-log event.
		"no notice types": &fakeDaemon{enabled: true, offered: []string{"run.log"}},
	} {
		t.Run(name, func(t *testing.T) {
			hub := newHub(t, daemon)
			messages, unsubscribe, _ := hub.Subscribe()
			defer unsubscribe()
			if got := next(t, messages); got.Kind != MessageState || got.Available {
				t.Fatalf("first message = %+v", got)
			}
			select {
			case got := <-messages:
				t.Fatalf("unexpected message %+v", got)
			case <-time.After(200 * time.Millisecond):
			}
			if fake, ok := daemon.(*fakeDaemon); ok && fake.request(0) != nil {
				t.Fatalf("subscribed with %v", fake.request(0).GetEventTypes())
			}
		})
	}
}

func TestStreamHandlerWritesEventsAndEndsOnClose(t *testing.T) {
	daemon := &fakeDaemon{enabled: true}
	daemon.script = append(daemon.script, func(ctx context.Context, stream *connect.ServerStream[agentcomposev2.WatchEventsResponse]) error {
		if err := hello(stream); err != nil {
			return err
		}
		if err := stream.Send(&agentcomposev2.WatchEventsResponse{Events: []*agentcomposev2.StreamEvent{
			{Type: "sandbox.status", Payload: &agentcomposev2.StreamEvent_SandboxStatus{SandboxStatus: &agentcomposev2.StreamSandboxStatus{SandboxId: "s9"}}},
		}}); err != nil {
			return err
		}
		<-ctx.Done()
		return nil
	})
	hub := newHub(t, daemon)
	server := httptest.NewServer(hub.Handler())
	defer server.Close()

	response, err := http.Get(server.URL)
	if err != nil {
		t.Fatal(err)
	}
	defer response.Body.Close()
	if got := response.Header.Get("Content-Type"); got != "text/event-stream" {
		t.Fatalf("content type = %q", got)
	}
	lines := make(chan string)
	go func() {
		scanner := bufio.NewScanner(response.Body)
		for scanner.Scan() {
			lines <- scanner.Text()
		}
		close(lines)
	}()
	want := []string{
		"event: state", `data: {"available":false}`, "",
		"event: state", `data: {"available":true}`, "",
		"event: notice", `data: {"type":"sandbox.status","sandbox_ids":["s9"]}`, "",
	}
	for _, expected := range want {
		select {
		case line := <-lines:
			if line != expected {
				t.Fatalf("line = %q, want %q", line, expected)
			}
		case <-time.After(waitFor):
			t.Fatalf("timed out waiting for %q", expected)
		}
	}

	closed := make(chan struct{})
	go func() { hub.Close(); close(closed) }()
	select {
	case <-closed:
	case <-time.After(waitFor):
		t.Fatal("hub did not close")
	}
	for line := range lines {
		if strings.HasPrefix(line, "event:") {
			t.Fatalf("event after close: %q", line)
		}
	}
}

func TestStreamHandlerRejectsOtherMethods(t *testing.T) {
	hub := newHub(t, &fakeDaemon{})
	response := httptest.NewRecorder()
	hub.Handler().ServeHTTP(response, httptest.NewRequest(http.MethodPost, StreamPath, nil))
	if response.Code != http.StatusMethodNotAllowed {
		t.Fatalf("status = %d", response.Code)
	}
}
