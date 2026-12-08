package storage

import (
	"strconv"
	"strings"
	"time"

	bolt "go.etcd.io/bbolt"
)

// capturedAt reads the capture time out of an Id (`<UnixNano>-<random hex>`).
// ok is false for an id that does not have that shape — it is then never pruned.
func capturedAt(id string) (time.Time, bool) {
	prefix, _, found := strings.Cut(id, "-")
	if !found {
		return time.Time{}, false
	}
	nanos, err := strconv.ParseInt(prefix, 10, 64)
	if err != nil {
		return time.Time{}, false
	}
	return time.Unix(0, nanos), true
}

// PruneOlderThan deletes every message captured before cutoff, with its raw
// copy, and returns how many went.
//
// It decides from the bucket's KEYS alone — the Id carries the capture time —
// so it never decodes a record to look at it. A mailbox that has grown to
// gigabytes is exactly the one where loading every message to read its date
// would run the process out of memory.
func (s *Storage) PruneOlderThan(cutoff time.Time) (int, error) {
	var expired []string
	err := s.db.Bolt.View(func(tx *bolt.Tx) error {
		b := tx.Bucket([]byte("MailData"))
		if b == nil {
			return nil
		}
		// storm keeps its indexes as nested buckets in here; they iterate with a
		// nil value and are skipped.
		return b.ForEach(func(k, v []byte) error {
			if v == nil {
				return nil
			}
			id := string(k)
			if at, ok := capturedAt(id); ok && at.Before(cutoff) {
				expired = append(expired, id)
			}
			return nil
		})
	})
	if err != nil {
		return 0, err
	}

	deleted := 0
	for _, id := range expired {
		if err := s.DeleteMessage(id); err != nil {
			return deleted, err
		}
		deleted++
	}
	return deleted, nil
}
