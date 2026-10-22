ALTER TABLE run_control.runs ADD COLUMN trace_parent text;
ALTER TABLE run_control.runs ADD CONSTRAINT runs_trace_parent_format CHECK (
  trace_parent IS NULL OR trace_parent ~ '^00-[a-f0-9]{32}-[a-f0-9]{16}-0[01]$'
);
INSERT INTO run_control.schema_migrations(version) VALUES(8);
