CREATE TABLE catalog.skills (
  id text PRIMARY KEY, tenant_id text NOT NULL, owner_uid text NOT NULL, slug text NOT NULL,
  latest_version integer NOT NULL CHECK(latest_version>0), active boolean NOT NULL DEFAULT true,
  revision integer NOT NULL DEFAULT 1 CHECK(revision>0),
  UNIQUE(tenant_id,owner_uid,slug)
);
CREATE TABLE catalog.skill_versions (
  skill_id text NOT NULL REFERENCES catalog.skills(id), version integer NOT NULL CHECK(version>0),
  visibility text NOT NULL CHECK(visibility IN ('private','tenant')),
  name text NOT NULL, description text NOT NULL, digest text NOT NULL,
  blob_key text NOT NULL UNIQUE, bytes integer NOT NULL CHECK(bytes>0 AND bytes<=262144),
  file_count integer NOT NULL CHECK(file_count BETWEEN 1 AND 21), request_hash text NOT NULL,
  created_at timestamptz NOT NULL DEFAULT now(), PRIMARY KEY(skill_id,version)
);
CREATE TRIGGER skill_version_immutable BEFORE UPDATE OR DELETE ON catalog.skill_versions
FOR EACH ROW EXECUTE FUNCTION catalog.reject_definition_change();
CREATE INDEX skill_owner ON catalog.skills(tenant_id,owner_uid);
INSERT INTO catalog.schema_migrations(version) VALUES(3);
