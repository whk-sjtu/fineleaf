CREATE TABLE IF NOT EXISTS review_figure_blobs (
  hash TEXT PRIMARY KEY, size INTEGER NOT NULL, staged_at INTEGER NOT NULL
);
CREATE TABLE IF NOT EXISTS review_figure_chunks (
  hash TEXT NOT NULL REFERENCES review_figure_blobs(hash) ON DELETE CASCADE,
  part INTEGER NOT NULL, data TEXT NOT NULL, PRIMARY KEY (hash, part)
);
CREATE TABLE IF NOT EXISTS review_figures (
  name TEXT PRIMARY KEY, hash TEXT NOT NULL REFERENCES review_figure_blobs(hash)
);
CREATE INDEX IF NOT EXISTS review_figures_hash ON review_figures(hash);
