import {
  Children,
  isValidElement,
  useEffect,
  useId,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
  type CSSProperties,
  type KeyboardEvent,
  type ReactNode,
} from 'react';
import { createPortal } from 'react-dom';
import { Icon } from './blue-ui';

export interface SelectOptionItem {
  value: string;
  label: string;
  disabled?: boolean;
}

export interface SelectChangeEvent {
  target: { value: string; name?: string };
  currentTarget: { value: string; name?: string };
}

export interface AtelierSelectProps {
  id?: string;
  name?: string;
  value?: string | number;
  defaultValue?: string | number;
  disabled?: boolean;
  required?: boolean;
  className?: string;
  title?: string;
  placeholder?: string;
  'aria-label'?: string;
  'aria-labelledby'?: string;
  onChange?: (event: SelectChangeEvent) => void;
  children?: ReactNode;
  options?: readonly SelectOptionItem[];
}

function flattenText(node: ReactNode): string {
  if (typeof node === 'string' || typeof node === 'number') return String(node);
  if (Array.isArray(node)) return node.map(flattenText).join('');
  if (isValidElement(node)) {
    const props = node.props as { children?: ReactNode };
    return flattenText(props.children);
  }
  return '';
}

function extractOptions(children: ReactNode): SelectOptionItem[] {
  const out: SelectOptionItem[] = [];
  const walk = (node: ReactNode) => {
    Children.forEach(node, (child) => {
      if (!isValidElement(child)) return;
      if (child.type === 'option') {
        const props = child.props as { value?: string | number; disabled?: boolean; children?: ReactNode };
        const label = flattenText(props.children).trim();
        const value = props.value !== undefined ? String(props.value) : label;
        out.push({ value, label: label || value, disabled: Boolean(props.disabled) });
      } else {
        const props = child.props as { children?: ReactNode };
        if (props?.children !== undefined) walk(props.children);
      }
    });
  };
  walk(children);
  return out;
}

export function AtelierSelect({
  id,
  name,
  value,
  defaultValue,
  disabled,
  className,
  title,
  placeholder,
  'aria-label': ariaLabel,
  'aria-labelledby': ariaLabelledBy,
  onChange,
  children,
  options: explicitOptions,
}: AtelierSelectProps) {
  const listId = useId();
  const rootRef = useRef<HTMLDivElement>(null);
  const triggerRef = useRef<HTMLButtonElement>(null);
  const menuRef = useRef<HTMLDivElement>(null);

  const items = useMemo(
    () => (explicitOptions ? [...explicitOptions] : extractOptions(children)),
    [explicitOptions, children],
  );

  const isControlled = value !== undefined;
  const [internalValue, setInternalValue] = useState<string>(() =>
    defaultValue !== undefined ? String(defaultValue) : items[0]?.value ?? '',
  );
  const currentValue = isControlled ? String(value) : internalValue;
  const selectedItem = items.find((item) => item.value === currentValue) ?? items[0];

  const [open, setOpen] = useState(false);
  const [activeIndex, setActiveIndex] = useState(0);
  const [menuStyle, setMenuStyle] = useState<CSSProperties>({});

  useEffect(() => {
    if (!isControlled && !items.some((item) => item.value === internalValue) && items[0]) {
      setInternalValue(items[0].value);
    }
  }, [isControlled, items, internalValue]);

  useLayoutEffect(() => {
    if (!open || !triggerRef.current) return;
    const place = () => {
      if (!triggerRef.current) return;
      const rect = triggerRef.current.getBoundingClientRect();
      const vw = window.innerWidth;
      const vh = window.innerHeight;
      const inDialog = Boolean(rootRef.current?.closest('dialog'));
      const topSafe = inDialog ? 8 : 54;
      const maxH = Math.min(280, Math.max(140, vh - topSafe - 24));
      const spaceBelow = Math.max(0, vh - rect.bottom - 12);
      const spaceAbove = Math.max(0, rect.top - topSafe - 8);
      const openUp = spaceBelow < Math.min(200, items.length * 36 + 14) && spaceAbove > spaceBelow;
      const width = Math.min(Math.max(rect.width, 160), vw - 16);
      const left = Math.max(8, Math.min(rect.left, vw - width - 8));
      const availH = Math.max(96, Math.min(maxH, openUp ? spaceAbove : spaceBelow));
      setMenuStyle({
        position: 'fixed',
        left: `${Math.round(left)}px`,
        minWidth: `${Math.round(width)}px`,
        maxWidth: `${Math.min(420, vw - 16)}px`,
        maxHeight: `${Math.round(availH)}px`,
        ...(openUp
          ? { bottom: `${Math.max(8, Math.round(vh - rect.top + 5))}px`, top: 'auto' }
          : { top: `${Math.max(topSafe, Math.round(rect.bottom + 5))}px`, bottom: 'auto' }),
        zIndex: 2400,
      });
    };
    place();
    window.addEventListener('resize', place);
    window.addEventListener('scroll', place, true);
    return () => {
      window.removeEventListener('resize', place);
      window.removeEventListener('scroll', place, true);
    };
  }, [open, items.length]);

  useEffect(() => {
    if (!open) return;
    const onPointerDown = (event: PointerEvent) => {
      const path = event.composedPath();
      if (rootRef.current && path.includes(rootRef.current)) return;
      if (menuRef.current && path.includes(menuRef.current)) return;
      setOpen(false);
    };
    const onKey = (event: globalThis.KeyboardEvent) => {
      if (event.key === 'Escape') {
        event.stopPropagation();
        setOpen(false);
        triggerRef.current?.focus();
      }
    };
    document.addEventListener('pointerdown', onPointerDown, true);
    window.addEventListener('keydown', onKey, true);
    return () => {
      document.removeEventListener('pointerdown', onPointerDown, true);
      window.removeEventListener('keydown', onKey, true);
    };
  }, [open]);

  const commit = (next: string) => {
    if (!isControlled) setInternalValue(next);
    setOpen(false);
    if (next !== currentValue || !isControlled) {
      const target = { value: next, ...(name ? { name } : {}) };
      onChange?.({ target, currentTarget: target });
    }
    requestAnimationFrame(() => triggerRef.current?.focus());
  };

  const openMenu = () => {
    if (disabled || !items.length) return;
    const idx = Math.max(0, items.findIndex((i) => i.value === currentValue));
    setActiveIndex(idx);
    setOpen(true);
  };

  const onTriggerKeyDown = (event: KeyboardEvent<HTMLButtonElement>) => {
    if (disabled) return;
    if (event.key === 'ArrowDown' || event.key === 'ArrowUp' || event.key === 'Enter' || event.key === ' ') {
      event.preventDefault();
      if (!open) {
        openMenu();
        return;
      }
      if (event.key === 'Enter' || event.key === ' ') {
        const picked = items[activeIndex];
        if (picked && !picked.disabled) commit(picked.value);
        return;
      }
      const delta = event.key === 'ArrowDown' ? 1 : -1;
      for (let step = 1; step <= items.length; step++) {
        const candidate = (activeIndex + delta * step + items.length) % items.length;
        if (!items[candidate]?.disabled) {
          setActiveIndex(candidate);
          break;
        }
      }
    } else if (event.key === 'Escape' && open) {
      event.preventDefault();
      setOpen(false);
    }
  };

  return (
    <div ref={rootRef} className={`atelier-select${open ? ' is-open' : ''}${disabled ? ' is-disabled' : ''}${className ? ' ' + className : ''}`}>
      {name && <input type="hidden" name={name} value={currentValue} />}
      <button
        ref={triggerRef}
        id={id}
        type="button"
        role="combobox"
        aria-haspopup="listbox"
        aria-expanded={open}
        aria-controls={open ? listId : undefined}
        aria-label={ariaLabel}
        aria-labelledby={ariaLabelledBy}
        title={title ?? selectedItem?.label}
        disabled={disabled}
        className="atelier-select-trigger"
        onClick={() => (open ? setOpen(false) : openMenu())}
        onKeyDown={onTriggerKeyDown}
      >
        <span className="atelier-select-value">{selectedItem?.label ?? placeholder ?? ''}</span>
        <span className="atelier-select-caret" aria-hidden="true">
          <Icon name="down" size={12} />
        </span>
      </button>
      {open && (() => {
        const listbox = (
          <div ref={menuRef} id={listId} role="listbox" className="atelier-select-menu" style={menuStyle} aria-label={ariaLabel}>
            {items.map((item, idx) => {
              const isSelected = item.value === currentValue;
              const isActive = idx === activeIndex;
              return (
                <button
                  key={`${item.value}::${idx}`}
                  type="button"
                  role="option"
                  aria-selected={isSelected}
                  disabled={item.disabled}
                  className={`atelier-select-option${isSelected ? ' is-selected' : ''}${isActive ? ' is-active' : ''}`}
                  onMouseEnter={() => setActiveIndex(idx)}
                  onMouseDown={(e) => e.preventDefault()}
                  onClick={() => !item.disabled && commit(item.value)}
                >
                  <span className="atelier-select-option-label">{item.label}</span>
                  {isSelected && (
                    <span className="atelier-select-check" aria-hidden="true">
                      <Icon name="check" size={13} />
                    </span>
                  )}
                </button>
              );
            })}
          </div>
        );
        const portalHost =
          rootRef.current?.closest('dialog') ??
          rootRef.current?.closest('.v10-root') ??
          (typeof document !== 'undefined' ? document.body : null);
        return portalHost ? createPortal(listbox, portalHost) : listbox;
      })()}
    </div>
  );
}
