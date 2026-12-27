import { t as tr } from '@/lib/i18n';

export function DeviceFilter({ active = false, offline, onToggle }: {
  active?: boolean; offline?: boolean; onToggle: () => void;
}) {
  return (
    <button type="button" data-device-filter aria-pressed={active} disabled={offline} onClick={onToggle}
      className={`chip whitespace-nowrap ${active ? 'chip-active' : ''}`}>
      {tr('On this device')}
    </button>
  );
}
