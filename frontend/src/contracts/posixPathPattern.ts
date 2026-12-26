// The frontend's copy of POSIX_ABSOLUTE_PATH in core/posix_paths.py, which says what it takes for a path
// and what it leaves alone. One case table (tests/fixtures/posix_path_cases.json) is read by the tests of
// both, so change the two together. Always compile it without regard to case.
// CRITICAL: keep the run of segments bounded. Every slash can start a match, so an unlimited run makes
// a failing search quadratic in the text.
export const POSIX_ABSOLUTE_PATH =
  "(?<![A-Za-z0-9_/<.~-])/" +
  "(?:(?:home|mnt|tmp|var|Users|private|workspace|root|opt|srv|data|media|usr|etc|run|Volumes|" +
  "nfs|content|scratch)/[^\\s,;]*" +
  // GUARD: this branch only. A relative path written in Chinese, Japanese or Korean puts a letter of
  // that language before the slash. CJK punctuation and the full-width forms stay out of the class.
  "|(?<![\\u3040-\\u30ff\\u3400-\\u9fff\\uf900-\\ufaff\\uac00-\\ud7af]/)" +
  "(?:[^/\\s\"'`<>|,;]+/){1,32}[^/\\s\"'`<>|,;]*" +
  "\\.(?:safetensors|gguf|ckpt|pt|pth|onnx|bin|json|png|jpg|jpeg|webp|gif|mp4|webm|mov|mkv|wav|" +
  "flac|mp3|txt|log|yaml|yml|toml|py)(?![A-Za-z0-9_]))";
