import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from '@/components/ui/select';
import './themed-select.css';

type Props<T extends string> = {
  id: string;
  value: T;
  options: readonly { value: T; label: string }[];
  onChange: (value: T) => void;
  disabled?: boolean;
  className?: string;
  /** Shown while nothing is chosen. */
  placeholder?: string;
  'data-testid'?: string;
};

/** The one dropdown used across the app: a themed list in place of the system popup. */
export function ThemedSelect<T extends string>({ id, value, options, onChange, disabled, className, placeholder, 'data-testid': testId }: Props<T>) {
  return (
    <Select value={value} disabled={disabled} onValueChange={(next) => onChange(next as T)}>
      <SelectTrigger id={id} className={className ? `themed-select ${className}` : 'themed-select'} data-testid={testId} data-value={value}>
        <SelectValue placeholder={placeholder} />
      </SelectTrigger>
      <SelectContent className="themed-select-list" collisionPadding={12}>
        {options.map((option) => (
          <SelectItem key={option.value} value={option.value} className="themed-select-option">{option.label}</SelectItem>
        ))}
      </SelectContent>
    </Select>
  );
}
