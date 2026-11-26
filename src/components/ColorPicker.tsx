import { TAG_COLORS } from "../lib/types";

interface Props {
  value: string | null | undefined;
  onChange: (color: string | null) => void;
  /** Text for the "no colour" choice, e.g. "Use folder colour". */
  noneLabel?: string;
}

/** Colour tag picker: preset swatches, a custom colour, or none. */
export function ColorPicker({ value, onChange, noneLabel = "None" }: Props) {
  const custom = value && !TAG_COLORS.some((c) => c.value === value.toLowerCase());
  return (
    <div className="color-picker" role="radiogroup" aria-label="Colour">
      <button
        type="button"
        className={"swatch none" + (!value ? " selected" : "")}
        title={noneLabel}
        aria-label={noneLabel}
        onClick={() => onChange(null)}
      />
      {TAG_COLORS.map((c) => (
        <button
          type="button"
          key={c.value}
          className={"swatch" + (value?.toLowerCase() === c.value ? " selected" : "")}
          style={{ background: c.value }}
          title={c.name}
          aria-label={c.name}
          onClick={() => onChange(c.value)}
        />
      ))}
      <label className={"swatch custom" + (custom ? " selected" : "")} title="Other colour…" style={custom ? { background: value! } : undefined}>
        <input type="color" aria-label="Other colour" value={value ?? "#888888"} onChange={(e) => onChange(e.target.value)} />
      </label>
    </div>
  );
}
