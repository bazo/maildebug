package storage

import (
	"fmt"
	"os"
	"testing"
	"time"

	"maildebug/types"
)

func saveAt(t *testing.T, s *Storage, at time.Time, subject string) string {
	t.Helper()
	id := fmt.Sprintf("%d-%s", at.UnixNano(), subject)
	if err := s.SaveMessage(&types.MailData{Id: id, Subject: subject, Date: at}); err != nil {
		t.Fatalf("save %s: %v", subject, err)
	}
	if err := os.WriteFile(s.RawPath(id), []byte("raw"), 0644); err != nil {
		t.Fatalf("raw %s: %v", subject, err)
	}
	return id
}

// Retention decides by capture time (the Id), deletes the raw copy with the
// record, and leaves everything newer — and anything whose id it cannot read.
func TestPruneOlderThanDeletesOnlyExpiredMessages(t *testing.T) {
	s := openTemp(t)
	now := time.Now()

	old := saveAt(t, s, now.Add(-15*24*time.Hour), "old")
	edge := saveAt(t, s, now.Add(-13*24*time.Hour), "recent")
	fresh := saveAt(t, s, now, "fresh")
	if err := s.SaveMessage(&types.MailData{Id: "not-a-timestamp", Subject: "odd"}); err != nil {
		t.Fatalf("save odd: %v", err)
	}

	deleted, err := s.PruneOlderThan(now.Add(-14 * 24 * time.Hour))
	if err != nil {
		t.Fatalf("prune: %v", err)
	}
	if deleted != 1 {
		t.Fatalf("deleted %d, want 1", deleted)
	}
	if _, err := s.LoadMessage(old); err == nil {
		t.Fatalf("expired message still there")
	}
	if _, err := os.Stat(s.RawPath(old)); !os.IsNotExist(err) {
		t.Fatalf("expired raw copy still on disk (err=%v)", err)
	}
	for _, id := range []string{edge, fresh, "not-a-timestamp"} {
		if _, err := s.LoadMessage(id); err != nil {
			t.Fatalf("%s was pruned: %v", id, err)
		}
	}

	_, total, err := s.LoadMessages(1, 50)
	if err != nil || total != 3 {
		t.Fatalf("listing after prune: total=%d err=%v, want 3", total, err)
	}
}

func TestPruneOnEmptyStoreIsANoop(t *testing.T) {
	s := openTemp(t)
	deleted, err := s.PruneOlderThan(time.Now())
	if err != nil || deleted != 0 {
		t.Fatalf("deleted=%d err=%v", deleted, err)
	}
}
