package orchestrator

import (
	"fmt"
	"slices"
	"sort"
	"sync"
)

// TaskDAG manages task dependency validation, cycle detection, deterministic topological ordering,
// priority FIFO readiness, and failure propagation (M03).
type TaskDAG struct {
	mu      sync.Mutex
	tasks   map[string]TaskSpec
	order   []string // Deterministic insertion/topological order
	states  map[string]TaskState
	results map[string]TaskResult
	deps    map[string][]string // taskID -> prerequisite taskIDs
	revDeps map[string][]string // taskID -> dependent taskIDs
}

// NewTaskDAG validates all tasks and dependencies, rejecting missing prerequisites or cycles with ErrTaskCycle (M03).
func NewTaskDAG(specs []TaskSpec) (*TaskDAG, error) {
	if len(specs) == 0 {
		return nil, fmt.Errorf("%w: empty task graph", ErrInvalidTransition)
	}
	d := &TaskDAG{
		tasks:   make(map[string]TaskSpec, len(specs)),
		states:  make(map[string]TaskState, len(specs)),
		results: make(map[string]TaskResult, len(specs)),
		deps:    make(map[string][]string, len(specs)),
		revDeps: make(map[string][]string, len(specs)),
	}
	for _, sp := range specs {
		if sp.TaskID == "" {
			return nil, fmt.Errorf("%w: task missing taskId", ErrInvalidTransition)
		}
		if _, dup := d.tasks[sp.TaskID]; dup {
			return nil, fmt.Errorf("%w: duplicate taskId %s", ErrInvalidTransition, sp.TaskID)
		}
		sp.PageIDs = slices.Clone(sp.PageIDs)
		sp.AllowedTools = slices.Clone(sp.AllowedTools)
		sp.DependsOn = slices.Clone(sp.DependsOn)
		d.tasks[sp.TaskID] = sp
		d.states[sp.TaskID] = TaskPending
		d.deps[sp.TaskID] = sp.DependsOn
	}
	// Verify every prerequisite exists and wire reverse edges.
	for id, prereqs := range d.deps {
		for _, pre := range prereqs {
			if pre == id {
				return nil, fmt.Errorf("%w: self-dependency on %s", ErrTaskCycle, id)
			}
			if _, ok := d.tasks[pre]; !ok {
				return nil, fmt.Errorf("%w: unknown dependency %s for task %s", ErrInvalidTransition, pre, id)
			}
			d.revDeps[pre] = append(d.revDeps[pre], id)
		}
	}
	// Deterministic Kahn topological sort to detect cycles before execution.
	inDeg := make(map[string]int, len(d.tasks))
	var zero []string
	for id := range d.tasks {
		inDeg[id] = len(d.deps[id])
		if inDeg[id] == 0 {
			zero = append(zero, id)
		}
	}
	sort.Slice(zero, func(i, j int) bool {
		a, b := d.tasks[zero[i]], d.tasks[zero[j]]
		if a.Priority != b.Priority {
			return a.Priority > b.Priority
		}
		return a.TaskID < b.TaskID
	})

	var topo []string
	for len(zero) > 0 {
		cur := zero[0]
		zero = zero[1:]
		topo = append(topo, cur)
		children := append([]string(nil), d.revDeps[cur]...)
		sort.Strings(children)
		for _, ch := range children {
			inDeg[ch]--
			if inDeg[ch] == 0 {
				zero = append(zero, ch)
			}
		}
		sort.Slice(zero, func(i, j int) bool {
			a, b := d.tasks[zero[i]], d.tasks[zero[j]]
			if a.Priority != b.Priority {
				return a.Priority > b.Priority
			}
			return a.TaskID < b.TaskID
		})
	}
	if len(topo) != len(d.tasks) {
		return nil, fmt.Errorf("%w: dependency cycle detected in task graph", ErrTaskCycle)
	}
	d.order = topo
	// Mark root tasks as Ready.
	for _, id := range d.order {
		if len(d.deps[id]) == 0 {
			d.states[id] = TaskReady
		}
	}
	return d, nil
}

// TopoOrder returns the deterministic topological ordering of all task IDs.
func (d *TaskDAG) TopoOrder() []string {
	d.mu.Lock()
	defer d.mu.Unlock()
	return append([]string(nil), d.order...)
}

// ClaimNextReady claims the highest-priority Ready task (FIFO/deterministic by TaskID on tie).
func (d *TaskDAG) ClaimNextReady() (TaskSpec, bool) {
	d.mu.Lock()
	defer d.mu.Unlock()
	var ready []TaskSpec
	for _, id := range d.order {
		if d.states[id] == TaskReady {
			ready = append(ready, d.tasks[id])
		}
	}
	if len(ready) == 0 {
		return TaskSpec{}, false
	}
	sort.SliceStable(ready, func(i, j int) bool {
		if ready[i].Priority != ready[j].Priority {
			return ready[i].Priority > ready[j].Priority
		}
		return ready[i].TaskID < ready[j].TaskID
	})
	picked := ready[0]
	d.states[picked.TaskID] = TaskClaimed
	return picked, true
}

func (d *TaskDAG) MarkExecuting(taskID string) {
	d.mu.Lock()
	defer d.mu.Unlock()
	if d.states[taskID] == TaskClaimed || d.states[taskID] == TaskReady {
		d.states[taskID] = TaskExecuting
	}
}

// A pause can win the race for a global execution slot after a claim. Return
// that slot to other runs instead of keeping it occupied while paused.
func (d *TaskDAG) releaseClaim(taskID string) {
	d.mu.Lock()
	defer d.mu.Unlock()
	if d.states[taskID] == TaskClaimed {
		d.states[taskID] = TaskReady
	}
}

// MarkCompleted transitions taskID -> TaskReturned and unlocks any Pending dependents whose prerequisites are all done.
func (d *TaskDAG) MarkCompleted(res TaskResult) {
	d.mu.Lock()
	defer d.mu.Unlock()
	res.State = TaskReturned
	d.states[res.TaskID] = TaskReturned
	d.results[res.TaskID] = res
	for _, child := range d.revDeps[res.TaskID] {
		if d.states[child] != TaskPending {
			continue
		}
		allDone := true
		for _, pre := range d.deps[child] {
			if d.states[pre] != TaskReturned {
				allDone = false
				break
			}
		}
		if allDone {
			d.states[child] = TaskReady
		}
	}
}

// MarkFailed records failure on taskID and automatically marks all transitive Pending dependents as TaskSkipped (M03).
func (d *TaskDAG) MarkFailed(res TaskResult) []string {
	d.mu.Lock()
	defer d.mu.Unlock()
	if res.State != TaskCanceled {
		res.State = TaskFailed
	}
	d.states[res.TaskID] = res.State
	d.results[res.TaskID] = res

	var skipped []string
	queue := append([]string(nil), d.revDeps[res.TaskID]...)
	for len(queue) > 0 {
		cur := queue[0]
		queue = queue[1:]
		if d.states[cur] == TaskPending || d.states[cur] == TaskReady {
			d.states[cur] = TaskSkipped
			d.results[cur] = TaskResult{
				TaskID:       cur,
				Role:         d.tasks[cur].Role,
				State:        TaskSkipped,
				ErrorCode:    "DEPENDENCY_FAILED",
				ErrorMessage: fmt.Sprintf("Skipped because prerequisite task %s did not complete.", res.TaskID),
			}
			skipped = append(skipped, cur)
			queue = append(queue, d.revDeps[cur]...)
		}
	}
	return skipped
}

// CancelRemaining marks all non-terminal tasks as TaskCanceled.
func (d *TaskDAG) CancelRemaining() {
	d.mu.Lock()
	defer d.mu.Unlock()
	for _, id := range d.order {
		switch d.states[id] {
		case TaskPending, TaskReady, TaskClaimed, TaskExecuting:
			d.states[id] = TaskCanceled
			if _, exists := d.results[id]; !exists {
				d.results[id] = TaskResult{
					TaskID:       id,
					Role:         d.tasks[id].Role,
					State:        TaskCanceled,
					ErrorCode:    "RUN_CANCELED",
					ErrorMessage: "Canceled before completion.",
				}
			}
		}
	}
}

// AllTerminal returns true when every task has reached Returned, Failed, Skipped, or Canceled.
func (d *TaskDAG) AllTerminal() bool {
	d.mu.Lock()
	defer d.mu.Unlock()
	for _, st := range d.states {
		switch st {
		case TaskReturned, TaskFailed, TaskSkipped, TaskCanceled:
		default:
			return false
		}
	}
	return true
}

// Snapshot returns copies of task states and results for inspection & aggregation.
func (d *TaskDAG) Snapshot() (states map[string]TaskState, results map[string]TaskResult) {
	return d.snapshot(true)
}

// Internal aggregation can borrow immutable results after child drain. Public
// callers always own nested proposal bytes and evidence slices.
func (d *TaskDAG) snapshot(copyPayload bool) (states map[string]TaskState, results map[string]TaskResult) {
	d.mu.Lock()
	defer d.mu.Unlock()
	states = make(map[string]TaskState, len(d.states))
	for k, v := range d.states {
		states[k] = v
	}
	results = make(map[string]TaskResult, len(d.results))
	for k, v := range d.results {
		if copyPayload {
			v = v.clone()
		}
		results[k] = v
	}
	return states, results
}

func (r TaskResult) clone() TaskResult {
	r.Evidence = slices.Clone(r.Evidence)
	r.PatchSet = r.PatchSet.Clone()
	return r
}

func (d *TaskDAG) GetTask(id string) (TaskSpec, bool) {
	d.mu.Lock()
	defer d.mu.Unlock()
	t, ok := d.tasks[id]
	return t, ok
}
