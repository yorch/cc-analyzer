interface SearchFieldProps {
  label: string;
  placeholder: string;
  value: string;
  onChange: (value: string) => void;
  describedBy?: string;
  /** Keep the label for screen readers only, when a heading right above the
   *  field already says the same words. */
  hideLabel?: boolean;
}

export function SearchField({
  label,
  placeholder,
  value,
  onChange,
  describedBy,
  hideLabel = false,
}: SearchFieldProps) {
  return (
    <label className="search-field">
      <span className={hideLabel ? "sr-only" : undefined}>{label}</span>
      <input
        className="search"
        type="search"
        name="filter"
        autoComplete="off"
        placeholder={placeholder}
        value={value}
        aria-describedby={describedBy}
        onChange={(event) => onChange(event.target.value)}
      />
    </label>
  );
}
