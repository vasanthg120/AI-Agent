import shared from '../adminShared.module.css';

/** An organization in an admin list: its name, with its id beneath for support work. */
export function OrganizationCell({ id, name }: { id: string; name?: string | null }) {
  return (
    <td>
      <div className={name ? undefined : shared.muted}>{name || 'Deleted organization'}</div>
      <div className={shared.mono}>{id}</div>
    </td>
  );
}
