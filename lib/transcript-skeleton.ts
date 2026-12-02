import type { MonitorEvidenceMessage } from "./monitor-tools";

export function skeletonRows(rows: readonly MonitorEvidenceMessage[]) {
  const kept: MonitorEvidenceMessage[] = [];
  const omitted: MonitorEvidenceMessage[] = [];
  for (const row of rows) {
    if (row.role === "tool" && row.chunkIndex > 0 && row.chunkIndex < row.chunkCount - 1)
      omitted.push(row);
    else kept.push(row);
  }
  return {
    rows: kept,
    omitted: {
      chunks: omitted.length,
      bytes: omitted.length ? Buffer.byteLength(JSON.stringify(omitted)) : 0,
    },
  };
}

export function promptBytes(rows: readonly MonitorEvidenceMessage[]) {
  return Buffer.byteLength(JSON.stringify(JSON.stringify(rows)));
}

export function partition(rows: readonly MonitorEvidenceMessage[], limit: number) {
  // The outer quotes and brackets cost four bytes. A nonempty array also has one comma per
  // subsequent row, so add a comma to each row's size and subtract one from the fixed overhead.
  const overhead = promptBytes([]) - 1;
  const prefix = [0];
  for (const row of rows) prefix.push(prefix[prefix.length - 1] + promptBytes([row]) - overhead);
  const bytes = (start: number, end: number) => overhead + prefix[end] - prefix[start];
  const parts: MonitorEvidenceMessage[][] = [];
  let start = 0;
  let end = 0;
  const append = (next: number) => {
    if (start < end && bytes(start, next) > limit) {
      parts.push(rows.slice(start, end));
      start = end;
    }
    end = next;
  };

  for (let group = 0; group < rows.length;) {
    let next = group + 1;
    // The group ends at the next instruction or agent response, keeping intervening results
    // beside the response that issued their calls.
    while (next < rows.length && (rows[next].role === "tool" || rows[next].chunkIndex > 0)) next++;
    if (bytes(group, next) <= limit) append(next);
    else
      for (let message = group; message < next;) {
        let afterMessage = message + 1;
        while (afterMessage < next && rows[afterMessage].index === rows[message].index)
          afterMessage++;
        if (bytes(message, afterMessage) <= limit) append(afterMessage);
        else for (let chunk = message; chunk < afterMessage; chunk++) append(chunk + 1);
        message = afterMessage;
      }
    group = next;
  }
  if (start < end) parts.push(rows.slice(start, end));
  return parts;
}
