package jobs

import (
	"context"
	"errors"
	"fmt"
	"regexp"
	"slices"
	"sync"
)

type Priority int

const (
	PriorityBatch       Priority = 0
	PriorityInteractive Priority = 1
)

type State string

const (
	StateQueued    State = "queued"
	StateRunning   State = "running"
	StateDone      State = "done"
	StateError     State = "error"
	StateCancelled State = "cancelled"
)

type ProgressUpdate struct {
	ID        string `json:"id"`
	Operation string `json:"operation"`
	State     State  `json:"state"`
	Progress  int    `json:"progress"` // monotonically clamped to [0, 100]
	Stage     string `json:"stage"`
	Error     string `json:"error,omitempty"`
}

type WorkFunc func(ctx context.Context, report func(progress int, stage string)) error

type Request struct {
	ID        string
	Operation string
	Priority  Priority
	Work      WorkFunc
}

var (
	jobIDPattern = regexp.MustCompile(`^[a-zA-Z0-9-]{1,80}$`)
	ErrInvalidID = errors.New("INVALID_JOB_ID")
	ErrDuplicate = errors.New("DUPLICATE_JOB_ID")
	ErrQueueFull = errors.New("JOB_QUEUE_FULL")
	ErrClosed    = errors.New("SCHEDULER_CLOSED")
)

type queuedJob struct {
	req              Request
	ctx              context.Context
	cancel           context.CancelFunc
	stopQueuedCancel func() bool
	state            State
	progress         int
	stage            string
	doneCh           chan error
}

// Scheduler runs bounded interactive & batch background jobs with cancellation,
// pause/resume, monotonic progress updates, and leak-free graceful shutdown.
type Scheduler struct {
	mu       sync.Mutex
	cond     *sync.Cond
	maxQueue int
	workers  int
	paused   bool
	closed   bool
	running  int
	jobs     map[string]*queuedJob
	interQ   []*queuedJob
	batchQ   []*queuedJob
	onUpdate func(ProgressUpdate)
	wg       sync.WaitGroup
}

func NewScheduler(workers, maxQueue int, onUpdate func(ProgressUpdate)) *Scheduler {
	if workers <= 0 {
		workers = 2
	}
	if maxQueue <= 0 {
		maxQueue = 16
	}
	s := &Scheduler{
		maxQueue: maxQueue,
		workers:  workers,
		jobs:     make(map[string]*queuedJob),
		onUpdate: onUpdate,
	}
	s.cond = sync.NewCond(&s.mu)
	for i := 0; i < workers; i++ {
		s.wg.Add(1)
		go s.workerLoop()
	}
	return s
}

func (s *Scheduler) emit(u ProgressUpdate) {
	if s.onUpdate != nil {
		s.onUpdate(u)
	}
}

func (s *Scheduler) Submit(parent context.Context, req Request) (<-chan error, error) {
	if !jobIDPattern.MatchString(req.ID) || req.Work == nil {
		return nil, ErrInvalidID
	}
	s.mu.Lock()
	if s.closed {
		s.mu.Unlock()
		return nil, ErrClosed
	}
	if _, exists := s.jobs[req.ID]; exists {
		s.mu.Unlock()
		return nil, ErrDuplicate
	}
	if len(s.jobs) >= s.maxQueue {
		s.mu.Unlock()
		return nil, ErrQueueFull
	}
	ctx, cancel := context.WithCancel(parent)
	j := &queuedJob{
		req:    req,
		ctx:    ctx,
		cancel: cancel,
		state:  StateQueued,
		doneCh: make(chan error, 1),
	}
	s.jobs[req.ID] = j
	// A paused queue may never be resumed. Release a canceled ticket even
	// without a worker, and never let an old callback cancel a reused ID.
	j.stopQueuedCancel = context.AfterFunc(parent, func() { s.cancelQueuedOrRunning(j.req.ID, j) })
	if req.Priority == PriorityInteractive {
		s.interQ = append(s.interQ, j)
	} else {
		s.batchQ = append(s.batchQ, j)
	}
	s.cond.Signal()
	s.mu.Unlock()

	s.emit(ProgressUpdate{ID: req.ID, Operation: req.Operation, State: StateQueued, Progress: 0})
	return j.doneCh, nil
}

func (s *Scheduler) Cancel(id string) bool {
	return s.cancelQueuedOrRunning(id, nil)
}

func (s *Scheduler) cancelQueuedOrRunning(id string, expected *queuedJob) bool {
	s.mu.Lock()
	j, ok := s.jobs[id]
	if !ok || (expected != nil && expected != j) {
		s.mu.Unlock()
		return false
	}
	wasQueued := j.state == StateQueued
	j.cancel()
	if wasQueued {
		j.stopQueuedCancel()
		j.req.Work = nil
		j.state = StateCancelled
		s.removeFromQueueLocked(id)
		delete(s.jobs, id)
		j.doneCh <- context.Canceled
		close(j.doneCh)
		s.mu.Unlock()
		s.emit(ProgressUpdate{ID: id, Operation: j.req.Operation, State: StateCancelled, Progress: j.progress})
		return true
	}
	s.mu.Unlock()
	return true
}

func (s *Scheduler) removeFromQueueLocked(id string) {
	filter := func(q []*queuedJob) []*queuedJob {
		for i, item := range q {
			if item.req.ID == id {
				q = slices.Delete(q, i, i+1)
				if len(q) == 0 {
					return nil
				}
				return q
			}
		}
		return q
	}
	s.interQ = filter(s.interQ)
	s.batchQ = filter(s.batchQ)
}

func (s *Scheduler) Pause() {
	s.mu.Lock()
	s.paused = true
	s.mu.Unlock()
}

func (s *Scheduler) Resume() {
	s.mu.Lock()
	s.paused = false
	s.cond.Broadcast()
	s.mu.Unlock()
}

func (s *Scheduler) ActiveCount() int {
	s.mu.Lock()
	defer s.mu.Unlock()
	return len(s.jobs)
}

// Shutdown cancels all queued and running jobs and waits until every worker goroutine exits.
func (s *Scheduler) Shutdown() {
	s.mu.Lock()
	if s.closed {
		s.mu.Unlock()
		return
	}
	s.closed = true
	s.paused = false
	var canceledQueued []*queuedJob
	for id, j := range s.jobs {
		j.cancel()
		if j.state == StateQueued {
			j.stopQueuedCancel()
			j.req.Work = nil
			j.state = StateCancelled
			delete(s.jobs, id)
			canceledQueued = append(canceledQueued, j)
		}
	}
	s.interQ = nil
	s.batchQ = nil
	s.cond.Broadcast()
	s.mu.Unlock()

	for _, j := range canceledQueued {
		j.doneCh <- context.Canceled
		close(j.doneCh)
		s.emit(ProgressUpdate{ID: j.req.ID, Operation: j.req.Operation, State: StateCancelled})
	}
	s.wg.Wait()
}

func (s *Scheduler) popNextLocked() *queuedJob {
	queue := &s.interQ
	if len(*queue) == 0 {
		queue = &s.batchQ
	}
	if len(*queue) == 0 {
		return nil
	}
	j := (*queue)[0]
	(*queue)[0] = nil
	*queue = (*queue)[1:]
	if len(*queue) == 0 {
		*queue = nil
	}
	return j
}

func (s *Scheduler) workerLoop() {
	defer s.wg.Done()
	for {
		s.mu.Lock()
		for !s.closed && (s.paused || (len(s.interQ) == 0 && len(s.batchQ) == 0)) {
			s.cond.Wait()
		}
		if s.closed {
			s.mu.Unlock()
			return
		}
		j := s.popNextLocked()
		if j == nil {
			s.mu.Unlock()
			continue
		}
		j.stopQueuedCancel()
		j.stopQueuedCancel = nil
		j.state = StateRunning
		s.running++
		s.mu.Unlock()

		err := j.ctx.Err()
		if err == nil {
			s.emit(ProgressUpdate{ID: j.req.ID, Operation: j.req.Operation, State: StateRunning, Progress: 0})
			if err = j.ctx.Err(); err == nil {
				err = s.runJobSafely(j)
			}
		}

		s.mu.Lock()
		s.running--
		finalState := StateDone
		errText := ""
		if errors.Is(err, context.Canceled) || j.ctx.Err() != nil {
			finalState = StateCancelled
			err = context.Canceled
		} else if err != nil {
			finalState = StateError
			errText = err.Error()
		} else {
			j.progress = 100
		}
		j.state = finalState
		// A client holding the progress callback must not pin captured page data.
		j.req.Work = nil
		delete(s.jobs, j.req.ID)
		prog := j.progress
		stage := j.stage
		j.cancel()
		j.doneCh <- err
		close(j.doneCh)
		s.mu.Unlock()

		s.emit(ProgressUpdate{
			ID:        j.req.ID,
			Operation: j.req.Operation,
			State:     finalState,
			Progress:  prog,
			Stage:     stage,
			Error:     errText,
		})
	}
}

func (s *Scheduler) runJobSafely(j *queuedJob) (retErr error) {
	defer func() {
		if r := recover(); r != nil {
			retErr = fmt.Errorf("job panic: %v", r)
		}
	}()
	return j.req.Work(j.ctx, func(progress int, stage string) {
		s.mu.Lock()
		if j.state != StateRunning {
			s.mu.Unlock()
			return
		}
		if progress < 0 {
			progress = 0
		}
		if progress > 100 {
			progress = 100
		}
		if progress > j.progress {
			j.progress = progress
		}
		j.stage = stage
		cur := j.progress
		s.mu.Unlock()
		s.emit(ProgressUpdate{
			ID:        j.req.ID,
			Operation: j.req.Operation,
			State:     StateRunning,
			Progress:  cur,
			Stage:     stage,
		})
	})
}
