CREATE TABLE run_control.skill_calls (
  id uuid PRIMARY KEY,
  run_id uuid NOT NULL REFERENCES run_control.runs(id),
  attempt integer NOT NULL CHECK(attempt>0),
  invocation_id uuid NOT NULL,
  step_id text,
  name text, skill_id text, version integer, source text CHECK(source IN ('inline','library')),
  operation text NOT NULL CHECK(operation IN ('load','resource')),
  trigger text NOT NULL CHECK(trigger IN ('model','user')),
  resource_path text,
  status text NOT NULL CHECK(status IN ('running','succeeded','failed')),
  started_at timestamptz NOT NULL DEFAULT clock_timestamp(),
  completed_at timestamptz, duration_ms integer CHECK(duration_ms>=0), error_code text,
  UNIQUE(run_id,attempt,invocation_id)
);
CREATE INDEX skill_calls_run_page ON run_control.skill_calls(run_id,id DESC);
INSERT INTO run_control.schema_migrations(version) VALUES(9);
