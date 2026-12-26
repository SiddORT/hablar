import { useMemo, useRef, useState } from 'react';
import { Check, ChevronsUpDown } from 'lucide-react';
import { Command, CommandEmpty, CommandInput, CommandItem, CommandList } from '@/components/ui/command';
import { Popover, PopoverContent, PopoverTrigger } from '@/components/ui/popover';
import './country-picker.css';

/** Some states have thousands of cities; the rest are reached by searching. */
const SHOWN = 100;
const fold = (text: string) => text.normalize('NFD').replace(/\p{M}/gu, '').toLowerCase().trim();

type Props = {
  name: 'country' | 'state' | 'city';
  label: string;
  value: string;
  options: string[];
  onChange: (value: string) => void;
  /** Lets the typed text be used when it is not in the list. */
  allowCustom?: boolean;
  placeholder: string;
  emptyText: string;
  loading?: boolean;
  disabled?: boolean;
  invalid?: boolean;
  describedBy?: string;
  onOpen?: () => void;
  /** Needed inside a modal dialog so the list can still scroll. */
  modal?: boolean;
};

/** A searchable dropdown that looks like the country calling code picker. */
export function LocationPicker({ name, label, value, options, onChange, allowCustom, placeholder, emptyText, loading, disabled, invalid, describedBy, onOpen, modal }: Props) {
  const [open, setOpen] = useState(false);
  const [search, setSearch] = useState('');
  const inputRef = useRef<HTMLInputElement>(null);
  const query = fold(search);
  const folded = useMemo(() => options.map((option) => [option, fold(option)] as const), [options]);
  const matches = useMemo(() => {
    const found = folded.filter(([, text]) => text.includes(query));
    // Names that start with the search come first, so Enter picks the expected one.
    if (query) found.sort((a, b) => Number(b[1].startsWith(query)) - Number(a[1].startsWith(query)));
    return found.map(([option]) => option);
  }, [folded, query]);
  const shown = matches.slice(0, SHOWN);
  // The current choice stays in view, so Enter on a just-opened list never replaces it.
  if (!query && matches.indexOf(value) >= SHOWN) shown.unshift(value);
  const typed = search.trim();
  const custom = allowCustom && typed && !folded.some(([, text]) => text === query) ? typed : '';

  function change(next: boolean) {
    setOpen(next);
    setSearch('');
    if (next) onOpen?.();
  }

  function choose(next: string) {
    onChange(next);
    change(false);
  }

  return (
    <Popover open={open} onOpenChange={change} modal={modal}>
      <PopoverTrigger asChild>
        <button
          type="button"
          role="combobox"
          id={`agent-${name}`}
          name={name}
          className="phone-country-select location-select"
          disabled={disabled}
          data-testid={`input-agent-${name}`}
          aria-label={`${label}: ${value || 'not selected'}`}
          aria-invalid={invalid}
          aria-describedby={describedBy}
          onKeyDown={(event) => {
            if (event.key === 'ArrowDown' || event.key === 'ArrowUp') {
              event.preventDefault();
              change(true);
            }
          }}
        >
          <span className={`country-selection${value ? '' : ' is-placeholder'}`}>{value || placeholder}</span>
          <ChevronsUpDown size={14} aria-hidden="true" />
        </button>
      </PopoverTrigger>
      <PopoverContent
        className="country-popover"
        align="start"
        collisionPadding={12}
        aria-label={`Choose a ${name}`}
        onOpenAutoFocus={(event) => {
          event.preventDefault();
          inputRef.current?.focus();
        }}
      >
        <Command label={label} defaultValue={value} shouldFilter={false} loop>
          <CommandInput
            ref={inputRef}
            value={search}
            onValueChange={setSearch}
            maxLength={100}
            aria-label={allowCustom ? `Search or type a ${name}` : `Search for a ${name}`}
            placeholder={allowCustom ? `Search or type a ${name}` : `Search for a ${name}`}
            data-testid={`input-agent-${name}-search`}
            autoComplete="off"
          />
          <CommandList aria-label={label} className="country-options">
            <CommandEmpty>{loading ? 'Loading…' : emptyText}</CommandEmpty>
            {shown.map((option) => (
              <CommandItem key={option} value={option} className="country-option" data-testid={`option-agent-${name}`} onSelect={() => choose(option)}>
                <span className="country-option-name">{option}</span>
                {value === option && <Check aria-label={`Current ${name}`} />}
              </CommandItem>
            ))}
            {custom && (
              <CommandItem value={`custom:${custom}`} className="country-option" data-testid={`option-agent-${name}-custom`} onSelect={() => choose(custom)}>
                <span className="country-option-name">Use “{custom}”</span>
              </CommandItem>
            )}
            {matches.length > SHOWN && <p className="location-more">Type to see more.</p>}
          </CommandList>
        </Command>
      </PopoverContent>
    </Popover>
  );
}
