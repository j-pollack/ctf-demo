import React from "react";
import { splitLines, withFlagTags } from "@/app/file-text-lines";

// Numbered lines of a file's text. The numbers come from a CSS counter, so selecting and copying
// the text takes none of them. A hidden flag shows as a tag.
export function FileLines({ text }: { text: string }) {
  return (
    <pre className="file-lines">
      {splitLines(text).map((line, index) => (
        <span className="file-line" key={index}>
          {withFlagTags(line).map((part, at) =>
            typeof part === "string" ? (
              part
            ) : (
              <span className="hidden-flag" data-testid="file-hidden-flag" key={at}>
                flag hidden
              </span>
            ),
          )}
        </span>
      ))}
    </pre>
  );
}
