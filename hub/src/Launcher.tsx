import type { Me } from './api';
import { Icon } from './ui';
import { linkProps, workspaceLink } from './router';

/** The front door: every department workspace, and which ones you can open */
export function Launcher({ me }: { me: Me }) {
  const first = me.user.name.split(/\s+/)[0];
  return (
    <div className="page">
      <div className="page-head">
        <div>
          <h1>Good to see you, {first}</h1>
          <p className="muted">Choose a workspace. Each department has its own; you only see the ones you belong to.</p>
        </div>
      </div>
      <div className="ws-grid">
        {me.workspaces.map(w => {
          const open = !!(w.role && w.url);
          const body = (
            <>
              <div className={`ws-top ws-${w.key}`}>
                <span className={`ws-mark ws-${w.key}`}>{w.name[0]}</span>
                {w.status === 'preview' && <span className="pill">Preview</span>}
                {w.status === 'planned' && <span className="pill quiet">Coming</span>}
              </div>
              <h2>{w.name}</h2>
              <p>{w.blurb}</p>
              <div className="ws-foot">
                {open ? <span className="ws-role">{w.roleLabel}</span>
                  : w.status === 'planned' ? <span className="muted">Not open yet</span>
                    : <span className="muted"><Icon name="lock" size={14} /> Ask its admin to add you</span>}
                {open && !w.url!.startsWith('/hub') && <span className="muted small">Opens Rep Hub <Icon name="external" size={13} /></span>}
              </div>
            </>
          );
          return open
            ? <a key={w.key} className="ws-card" {...workspaceLink(w.url!)}>{body}</a>
            : <div key={w.key} className="ws-card locked" aria-disabled="true">{body}</div>;
        })}
      </div>
      {me.workspaces.some(w => w.canManage) && (
        <p className="muted small">As a workspace admin you can choose who is in it: open the workspace, then <strong>People</strong>.
          {me.owner && <> As the owner you can also see <a {...linkProps('/member-support/people')}>who is in Member Support</a>.</>}</p>
      )}
    </div>
  );
}
