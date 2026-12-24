-- Keep all leads and their notes. Retain a record of displaced keys for review.
CREATE TABLE legacy_submission_ids (
  lead_id INTEGER PRIMARY KEY REFERENCES leads(id) ON DELETE CASCADE,
  submission_id TEXT NOT NULL
);

INSERT INTO legacy_submission_ids (lead_id, submission_id)
SELECT id, submission_id FROM leads
WHERE submission_id IS NOT NULL
  AND id NOT IN (SELECT MIN(id) FROM leads GROUP BY submission_id);

UPDATE leads SET submission_id = NULL WHERE id IN (SELECT lead_id FROM legacy_submission_ids);
CREATE UNIQUE INDEX leads_submission_id ON leads(submission_id);
