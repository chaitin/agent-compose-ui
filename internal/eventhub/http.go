package eventhub

import (
	"encoding/json"
	"fmt"
	"net/http"
	"time"
)

// StreamPath is where browsers open the notice stream (Server-Sent Events).
const StreamPath = "/api/ui/v1/events/stream"

// keepAlive is shorter than common proxy idle timeouts, so an idle stream
// survives nginx's proxy_read_timeout.
const keepAlive = 20 * time.Second

// Handler serves StreamPath. Each message is one SSE event:
//
//	event: state   data: {"available":true}
//	event: notice  data: Notice
//	event: resync  data: {}
//
// The stream ends when the hub drops the subscriber; the browser's EventSource
// reconnects and starts from a fresh state message.
func (h *Hub) Handler() http.Handler {
	return http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if r.Method != http.MethodGet {
			w.Header().Set("Allow", http.MethodGet)
			http.Error(w, "method not allowed", http.StatusMethodNotAllowed)
			return
		}
		controller := http.NewResponseController(w)
		messages, unsubscribe, ok := h.Subscribe()
		if !ok {
			http.Error(w, "shutting down", http.StatusServiceUnavailable)
			return
		}
		defer unsubscribe()
		header := w.Header()
		header.Set("Content-Type", "text/event-stream")
		header.Set("Cache-Control", "no-cache, no-transform")
		header.Set("X-Accel-Buffering", "no")
		w.WriteHeader(http.StatusOK)
		if err := controller.Flush(); err != nil {
			return
		}
		ticker := time.NewTicker(keepAlive)
		defer ticker.Stop()
		for {
			var err error
			select {
			case <-r.Context().Done():
				return
			case <-ticker.C:
				_, err = fmt.Fprint(w, ": keep-alive\n\n")
			case message, open := <-messages:
				if !open {
					return
				}
				err = writeMessage(w, message)
			}
			if err == nil {
				err = controller.Flush()
			}
			if err != nil {
				return
			}
		}
	})
}

func writeMessage(w http.ResponseWriter, message Message) error {
	var name string
	var data any
	switch message.Kind {
	case MessageState:
		name, data = "state", struct {
			Available bool `json:"available"`
		}{message.Available}
	case MessageNotice:
		name, data = "notice", message.Notice
	case MessageResync:
		name, data = "resync", struct{}{}
	default:
		return nil
	}
	encoded, err := json.Marshal(data)
	if err != nil {
		return err
	}
	_, err = fmt.Fprintf(w, "event: %s\ndata: %s\n\n", name, encoded)
	return err
}
