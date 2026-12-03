import React from "react";
import type { Piece } from "@/app/file-text-lines";

function PieceView({ piece }: { piece: Piece }) {
  if ("flag" in piece)
    return (
      <span className="hidden-flag" data-testid="file-hidden-flag">
        flag hidden
      </span>
    );
  return piece.classes.length ? (
    <span className={piece.classes.join(" ")}>{piece.text}</span>
  ) : (
    piece.text
  );
}

// Numbered rows of a file's text. The numbers come from a CSS counter, so selecting and copying the
// text takes none of them. A hidden flag shows as a tag. `language` is the highlighter's, or plain.
export function FileLines({ lines, language }: { lines: Piece[][]; language?: string }) {
  return (
    <pre className="file-lines hljs" data-language={language ?? "plain"}>
      {lines.map((line, index) => (
        <span className="file-line" key={index}>
          {line.map((piece, at) => (
            <PieceView piece={piece} key={at} />
          ))}
        </span>
      ))}
    </pre>
  );
}
