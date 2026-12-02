import React from "react";
import { Meter, MeterIndicator } from "@ui-sdk/react/meter";
import {
  Popover,
  PopoverContent,
  PopoverDescription,
  PopoverTitle,
  PopoverTrigger,
} from "@ui-sdk/react/popover";

function contextPercent(percent: number) {
  if (percent > 0 && percent < 1) return "<1%";
  if (percent > 100 && percent < 101) return ">100%";
  return `${Math.floor(percent)}%`;
}

export function SessionContext({
  tokens,
  capacity,
}: {
  tokens?: number | null;
  capacity?: number;
}) {
  const percent = tokens != null && capacity ? (tokens * 100) / capacity : undefined;
  const label = "Conversation context used";
  const count =
    tokens == null
      ? "Estimated token count unavailable"
      : `${tokens.toLocaleString("en-US")} estimated tokens`;
  const limit = capacity
    ? `${capacity.toLocaleString("en-US")} tokens of model capacity`
    : "Model capacity unavailable";
  const value = percent === undefined ? "—" : contextPercent(percent);
  return (
    <Popover>
      <PopoverTrigger
        className="pane-context"
        aria-label={percent === undefined ? label : `${label}, ${value}`}
        title={`${label}. ${count}. ${limit}.`}
        data-testid="session-context"
        data-state={tokens == null ? "unavailable" : tokens === 0 ? "empty" : "measured"}
      >
        <svg
          aria-hidden="true"
          width="16"
          height="16"
          viewBox="0 0 16 16"
          fill="none"
          stroke="currentColor"
          strokeLinecap="round"
          strokeLinejoin="round"
        >
          <path d="M5.5 3.5V2.5h9v6h-2v2l-2-2" />
          <path d="M1.5 5.5h9v6h-5l-3 2v-2h-1z" />
        </svg>
        {percent === undefined ? (
          <span className="pane-context-track" aria-hidden="true" />
        ) : (
          <Meter
            render={<span />}
            className="pane-context-track"
            value={percent}
            aria-hidden="true"
          >
            <MeterIndicator render={<span />} />
          </Meter>
        )}
        <span className="pane-context-value" aria-hidden="true">
          {value}
        </span>
      </PopoverTrigger>
      <PopoverContent
        align="start"
        className="pane-context-details"
        data-testid="session-context-details"
        keepMounted
      >
        <PopoverTitle render={<strong />}>{label}</PopoverTitle>
        <PopoverDescription>
          <span data-testid="session-context-estimate" data-tokens={tokens ?? undefined}>
            {count}
          </span>
          <span
            data-testid="session-context-window"
            data-state={capacity ? "known" : "unavailable"}
          >
            {limit}
          </span>
        </PopoverDescription>
      </PopoverContent>
    </Popover>
  );
}
