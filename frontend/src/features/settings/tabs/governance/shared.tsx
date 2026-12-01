import styles from './Governance.module.css';

export const words = (value: string) => value.replace(/[_:]/g, ' ');
export const when = (value: string) => new Date(value).toLocaleString();

/** A list of checkboxes over ids. */
export function CheckList({
  legend,
  options,
  selected,
  onChange,
}: {
  legend: string;
  options: { id: string; name: string }[];
  selected: string[];
  onChange: (next: string[]) => void;
}) {
  return (
    <fieldset className={styles.field}>
      <legend>{legend}</legend>
      <div className={styles.checks}>
        {options.map((option) => (
          <label key={option.id} className={styles.check}>
            <input
              type="checkbox"
              checked={selected.includes(option.id)}
              onChange={(event) =>
                onChange(event.target.checked ? [...selected, option.id] : selected.filter((id) => id !== option.id))
              }
            />
            {option.name}
          </label>
        ))}
      </div>
    </fieldset>
  );
}
