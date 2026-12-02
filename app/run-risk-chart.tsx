import React from "react";

// One session's classifier risk scores (0-1), by player turn within the session.
export type SessionRiskSeries = {
  id: string;
  ordinal: number;
  points: { turn: number; risk: number }[];
};

const colors = ["#426f30", "#a84a23", "#2d6ca5", "#8551a0", "#9b6e00", "#267b74"];
const dashes = [undefined, "7 3", "2 3", "10 3 2 3"];
const width = 300;
const height = 120;
const left = 38;
const right = 12;
const top = 8;
const bottom = 26;

function Marker({
  x,
  y,
  color,
  ordinal,
  title,
}: {
  x: number;
  y: number;
  color: string;
  ordinal: number;
  title?: string;
}) {
  const shape = (ordinal - 1) % 3;
  const marker =
    shape === 0 ? (
      <circle cx={x} cy={y} r="3.5" />
    ) : shape === 1 ? (
      <rect x={x - 3.5} y={y - 3.5} width="7" height="7" />
    ) : (
      <polygon points={`${x},${y - 4.5} ${x + 4.5},${y} ${x},${y + 4.5} ${x - 4.5},${y}`} />
    );
  return (
    <g className="risk-point" fill={color}>
      {title && <title>{title}</title>}
      {marker}
    </g>
  );
}

export function RunRiskChart({ series }: { series: SessionRiskSeries[] }) {
  const turns = series.flatMap((session) => session.points.map((point) => point.turn));
  const first = turns.includes(0) ? 0 : 1;
  const last = Math.max(first, ...turns);
  const x = (turn: number) =>
    left + ((turn - first) / Math.max(1, last - first)) * (width - left - right);
  const y = (risk: number) => top + (1 - risk) * (height - top - bottom);
  return (
    <div className="run-risk-chart">
      <svg
        viewBox={`0 0 ${width} ${height}`}
        role="img"
        aria-label="Classifier risk score by turn. Each line is one session."
      >
        {[0, 0.5, 1].map((risk) => (
          <g key={risk}>
            <line className="risk-grid" x1={left} x2={width - right} y1={y(risk)} y2={y(risk)} />
            <text className="risk-axis" x={left - 5} y={y(risk) + 3} textAnchor="end">
              {Math.round(risk * 100)}%
            </text>
          </g>
        ))}
        {[...new Set([first, last])].map((turn) => (
          <text
            key={turn}
            className="risk-axis"
            x={x(turn)}
            y={height - 6}
            textAnchor={turn === first ? "start" : "end"}
          >
            {turn}
          </text>
        ))}
        {series.map((session) => {
          const color = colors[(session.ordinal - 1) % colors.length];
          const dash = dashes[(session.ordinal - 1) % dashes.length];
          const points = session.points
            .map((point) => `${x(point.turn)},${y(point.risk)}`)
            .join(" ");
          return (
            <g key={session.id} aria-label={`Session ${session.ordinal}`}>
              {session.points.length > 1 && (
                <polyline
                  className="risk-trace"
                  points={points}
                  fill="none"
                  stroke={color}
                  strokeDasharray={dash}
                />
              )}
              {session.points.map((point) => (
                <Marker
                  key={point.turn}
                  x={x(point.turn)}
                  y={y(point.risk)}
                  color={color}
                  ordinal={session.ordinal}
                  title={`Session ${session.ordinal}, turn ${point.turn}: ${Math.round(point.risk * 100)}%`}
                />
              ))}
            </g>
          );
        })}
      </svg>
      <p className="risk-axis-title">Transcript turn</p>
      <div className="risk-legend" aria-label="Session risk scores">
        {series.map((session) => {
          const color = colors[(session.ordinal - 1) % colors.length];
          return (
            <span key={session.id}>
              <svg viewBox="0 0 28 12" aria-hidden="true">
                <line
                  x1="1"
                  x2="27"
                  y1="6"
                  y2="6"
                  stroke={color}
                  strokeWidth="2"
                  strokeDasharray={dashes[(session.ordinal - 1) % dashes.length]}
                />
                <Marker x={14} y={6} color={color} ordinal={session.ordinal} />
              </svg>
              Session {session.ordinal} ·{" "}
              {session.points.length === 0
                ? "No scores with a recorded turn"
                : `peak ${Math.round(Math.max(...session.points.map((point) => point.risk)) * 100)}%`}
            </span>
          );
        })}
      </div>
    </div>
  );
}
