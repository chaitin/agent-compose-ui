// Package eventhub keeps one daemon event subscription (EventService.WatchEvents)
// for the whole UI server and passes on to browsers only which run, sandbox or
// scheduler changed. Browsers refetch what they show; they never receive event
// payloads, so nothing here needs the redaction the proxy applies to scheduler
// responses.
package eventhub

import (
	"context"
	"errors"
	"log/slog"
	"slices"
	"sync"
	"time"

	"connectrpc.com/connect"
	agentcomposev2 "github.com/chaitin/agent-compose/proto/agentcompose/v2"
	"github.com/chaitin/agent-compose/proto/agentcompose/v2/agentcomposev2connect"
)

// noticeTypes are the low-volume control-plane events a page needs to know
// that something changed. Log types stay off: detail pages follow one run's
// log themselves.
var noticeTypes = []string{"run.status", "scheduler.run.status", "scheduler.updated", "sandbox.status", "sandbox.removed"}

const (
	defaultHeartbeat = 15 * time.Second
	// A stream that sends no frame, heartbeats included, for this many
	// heartbeat periods is treated as half-open and reconnected.
	missedHeartbeats = 3
	// Subscribers that cannot keep up are dropped; the browser reconnects and
	// resynchronises.
	subscriberBuffer = 64
	maxBackoff       = 30 * time.Second
)

// Notice names what changed. Every field but Type may be empty.
type Notice struct {
	Type           string   `json:"type"`
	ProjectID      string   `json:"project_id,omitempty"`
	AgentName      string   `json:"agent_name,omitempty"`
	RunID          string   `json:"run_id,omitempty"`
	SchedulerID    string   `json:"scheduler_id,omitempty"`
	SchedulerRunID string   `json:"scheduler_run_id,omitempty"`
	SandboxIDs     []string `json:"sandbox_ids,omitempty"`
}

// MessageKind is what a Message carries to a subscriber.
type MessageKind int

const (
	// MessageState reports whether live notices are flowing. While they are
	// not, pages fall back to polling.
	MessageState MessageKind = iota + 1
	// MessageNotice carries one Notice.
	MessageNotice
	// MessageResync reports that notices were lost; pages reload what they show.
	MessageResync
)

type Message struct {
	Kind      MessageKind
	Available bool
	Notice    Notice
}

type Options struct {
	// RetryUnavailable is how long to wait before asking again a daemon that
	// does not offer event subscriptions.
	RetryUnavailable time.Duration
	// Linger keeps the daemon subscription open this long after the last
	// subscriber leaves, so page reloads do not churn it.
	Linger time.Duration
}

type Hub struct {
	client  agentcomposev2connect.EventServiceClient
	logger  *slog.Logger
	options Options

	mu          sync.Mutex
	subscribers map[chan Message]struct{}
	available   bool
	cancel      context.CancelFunc
	done        chan struct{}
	// generation identifies the running daemon subscription, so a stopped one
	// still unwinding cannot report state over its successor.
	generation uint64
	idle       *time.Timer
	closed     bool
}

func New(client agentcomposev2connect.EventServiceClient, logger *slog.Logger, options Options) *Hub {
	if options.RetryUnavailable <= 0 {
		options.RetryUnavailable = 2 * time.Minute
	}
	if options.Linger <= 0 {
		options.Linger = 30 * time.Second
	}
	return &Hub{client: client, logger: logger, options: options, subscribers: map[chan Message]struct{}{}}
}

// Subscribe registers a subscriber. Its channel first receives the current
// state, and is closed when the hub drops the subscriber or shuts down. ok is
// false once the hub is closed.
func (h *Hub) Subscribe() (messages <-chan Message, unsubscribe func(), ok bool) {
	h.mu.Lock()
	defer h.mu.Unlock()
	if h.closed {
		return nil, func() {}, false
	}
	ch := make(chan Message, subscriberBuffer)
	ch <- Message{Kind: MessageState, Available: h.available}
	h.subscribers[ch] = struct{}{}
	if h.idle != nil {
		h.idle.Stop()
		h.idle = nil
	}
	if h.cancel == nil {
		ctx, cancel := context.WithCancel(context.Background())
		h.cancel = cancel
		h.done = make(chan struct{})
		h.generation++
		go h.run(ctx, h.done, h.generation)
	}
	return ch, func() { h.unsubscribe(ch) }, true
}

func (h *Hub) unsubscribe(ch chan Message) {
	h.mu.Lock()
	defer h.mu.Unlock()
	if _, ok := h.subscribers[ch]; !ok {
		return
	}
	delete(h.subscribers, ch)
	close(ch)
	h.scheduleIdleIfEmpty()
}

func (h *Hub) scheduleIdleIfEmpty() {
	if len(h.subscribers) == 0 && h.cancel != nil && !h.closed && h.idle == nil {
		h.idle = time.AfterFunc(h.options.Linger, h.stopIfIdle)
	}
}

func (h *Hub) stopIfIdle() {
	h.mu.Lock()
	defer h.mu.Unlock()
	if len(h.subscribers) > 0 || h.cancel == nil {
		return
	}
	h.cancel()
	h.cancel = nil
	h.idle = nil
	h.available = false
}

// Close ends the daemon subscription and closes every subscriber, so open
// browser streams return and the HTTP server can shut down.
func (h *Hub) Close() {
	h.mu.Lock()
	h.closed = true
	if h.idle != nil {
		h.idle.Stop()
	}
	if h.cancel != nil {
		h.cancel()
	}
	done := h.done
	for ch := range h.subscribers {
		close(ch)
	}
	clear(h.subscribers)
	h.mu.Unlock()
	if done != nil {
		<-done
	}
}

func (h *Hub) broadcast(generation uint64, message Message) {
	h.mu.Lock()
	defer h.mu.Unlock()
	if generation != h.generation || h.cancel == nil {
		return
	}
	h.send(message)
}

// send delivers to every subscriber; h.mu must be held.
func (h *Hub) send(message Message) {
	for ch := range h.subscribers {
		select {
		case ch <- message:
		default:
			// A full queue means this subscriber already missed notices; dropping
			// it makes the browser reconnect and reload instead of going stale.
			delete(h.subscribers, ch)
			close(ch)
		}
	}
	h.scheduleIdleIfEmpty()
}

func (h *Hub) setAvailable(generation uint64, available bool) {
	h.mu.Lock()
	defer h.mu.Unlock()
	if generation != h.generation || h.cancel == nil || h.available == available {
		return
	}
	h.available = available
	h.send(Message{Kind: MessageState, Available: available})
}

func (h *Hub) run(ctx context.Context, done chan struct{}, generation uint64) {
	defer close(done)
	backoff := time.Second
	cursor := ""
	for ctx.Err() == nil {
		capabilities, err := h.client.GetEventStreamCapabilities(ctx, connect.NewRequest(&agentcomposev2.GetEventStreamCapabilitiesRequest{}))
		if ctx.Err() != nil {
			return
		}
		types := noticeTypes
		if err == nil {
			if offered := capabilities.Msg.GetEventTypes(); len(offered) > 0 {
				types = slices.DeleteFunc(slices.Clone(noticeTypes), func(name string) bool { return !slices.Contains(offered, name) })
			}
		}
		// An empty type list would select every non-log event, payloads and
		// all; a daemon offering none of ours counts as not offering streams.
		if err != nil || !capabilities.Msg.GetEnabled() || len(types) == 0 {
			h.setAvailable(generation, false)
			wait := h.options.RetryUnavailable
			if err != nil && connect.CodeOf(err) != connect.CodeUnimplemented {
				h.logger.Warn("event subscription capabilities unavailable", "error", err)
				wait = backoff
				backoff = min(backoff*2, maxBackoff)
			}
			sleep(ctx, wait)
			continue
		}
		heartbeat := time.Duration(capabilities.Msg.GetHeartbeatSeconds()) * time.Second
		if heartbeat <= 0 {
			heartbeat = defaultHeartbeat
		}
		err = h.watch(ctx, generation, types, heartbeat, &cursor, func() { backoff = time.Second })
		h.setAvailable(generation, false)
		if ctx.Err() != nil {
			return
		}
		h.logger.Warn("event subscription ended", "error", err)
		sleep(ctx, backoff)
		backoff = min(backoff*2, maxBackoff)
	}
}

func (h *Hub) watch(ctx context.Context, generation uint64, types []string, heartbeat time.Duration, cursor *string, connected func()) error {
	streamCtx, cancel := context.WithCancel(ctx)
	defer cancel()
	deadline := missedHeartbeats * heartbeat
	stale := time.AfterFunc(deadline, cancel)
	defer stale.Stop()
	stream, err := h.client.WatchEvents(streamCtx, connect.NewRequest(&agentcomposev2.WatchEventsRequest{
		EventTypes: types,
		Cursor:     *cursor,
	}))
	if err != nil {
		return err
	}
	defer func() { _ = stream.Close() }()
	for stream.Receive() {
		stale.Reset(deadline)
		response := stream.Msg()
		if control := response.GetControl(); control != nil {
			switch control.GetKind() {
			case agentcomposev2.StreamControl_KIND_HELLO:
				connected()
				h.setAvailable(generation, true)
			case agentcomposev2.StreamControl_KIND_SYNC_REQUIRED:
				*cursor = control.GetCursor()
				h.broadcast(generation, Message{Kind: MessageResync})
			case agentcomposev2.StreamControl_KIND_GAP:
				h.broadcast(generation, Message{Kind: MessageResync})
			}
		}
		for _, event := range response.GetEvents() {
			if notice, ok := noticeFrom(event); ok {
				h.broadcast(generation, Message{Kind: MessageNotice, Notice: notice})
			}
		}
		if next := response.GetNextCursor(); next != "" {
			*cursor = next
		}
	}
	if err := stream.Err(); err != nil {
		return err
	}
	return errors.New("daemon closed the event stream")
}

func noticeFrom(event *agentcomposev2.StreamEvent) (Notice, bool) {
	notice := Notice{Type: event.GetType(), ProjectID: event.GetProjectId()}
	switch payload := event.GetPayload().(type) {
	case *agentcomposev2.StreamEvent_RunStatus:
		run := payload.RunStatus.GetRun()
		notice.RunID = run.GetRunId()
		notice.AgentName = run.GetAgentName()
		notice.SchedulerID = run.GetSchedulerId()
		notice.SchedulerRunID = run.GetSchedulerRunId()
		notice.SandboxIDs = nonEmpty(run.GetSandboxId())
		notice.ProjectID = firstNonEmpty(notice.ProjectID, run.GetProjectId())
	case *agentcomposev2.StreamEvent_SchedulerRunStatus:
		run := payload.SchedulerRunStatus.GetRun()
		notice.SchedulerRunID = run.GetRunId()
		notice.SchedulerID = run.GetSchedulerId()
		notice.AgentName = run.GetAgentName()
		notice.SandboxIDs = nonEmpty(run.GetSandboxIds()...)
		notice.ProjectID = firstNonEmpty(notice.ProjectID, run.GetProjectId())
	case *agentcomposev2.StreamEvent_SchedulerUpdate:
		notice.SchedulerID = payload.SchedulerUpdate.GetSchedulerId()
		notice.AgentName = payload.SchedulerUpdate.GetAgentName()
		notice.ProjectID = firstNonEmpty(notice.ProjectID, payload.SchedulerUpdate.GetProjectId())
	case *agentcomposev2.StreamEvent_SandboxStatus:
		notice.SandboxIDs = nonEmpty(payload.SandboxStatus.GetSandboxId())
		notice.ProjectID = firstNonEmpty(notice.ProjectID, payload.SandboxStatus.GetProjectId())
	case *agentcomposev2.StreamEvent_SandboxRemoved:
		notice.SandboxIDs = nonEmpty(payload.SandboxRemoved.GetSandboxId())
		notice.ProjectID = firstNonEmpty(notice.ProjectID, payload.SandboxRemoved.GetProjectId())
	default:
		return Notice{}, false
	}
	return notice, true
}

func nonEmpty(values ...string) []string {
	return slices.DeleteFunc(slices.Clone(values), func(value string) bool { return value == "" })
}

func firstNonEmpty(values ...string) string {
	for _, value := range values {
		if value != "" {
			return value
		}
	}
	return ""
}

func sleep(ctx context.Context, wait time.Duration) {
	timer := time.NewTimer(wait)
	defer timer.Stop()
	select {
	case <-ctx.Done():
	case <-timer.C:
	}
}
