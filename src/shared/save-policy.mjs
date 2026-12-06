/** Version-one container: ASCII signature/version, UTF-8 JSON, binary SHA-256. */
export const SAVE = Object.freeze({
  signature: "TRPGSAVE:1\n", // Unknown container versions are rejected, never guessed.
  overheadBytes: 43, // Eleven signature bytes plus 32 digest bytes count toward 1 GiB.
  chunkBytes: 65536, // Bounded disk and serialization working buffer.
  scalarBytes: 4194304, // A single scalar cannot exceed the existing card/template ceiling.
  minuteMs: 60000, // Local autosave intervals are specified in minutes.
  pageSize: 30, // Bounded local file listing; all manual files remain reachable by paging.
  validationSliceMs: 8, // Cooperative online schema validation yields between bounded units after this CPU budget.
});
