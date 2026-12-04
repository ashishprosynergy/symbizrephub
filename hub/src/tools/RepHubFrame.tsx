/* Member Support is today's Rep Hub, running as it is inside the hub's frame.
   Same sign-in (the session is shared), nothing in Rep Hub changes. */
import { Icon } from '../ui';

export function RepHubFrame() {
  return (
    <div className="frame-page">
      <div className="frame-bar small">
        <span className="muted">Rep Hub, inside Symbiz Hub. Everything works as it always has.</span>
        <a href="/" target="_blank" rel="noreferrer" className="linkish">Open Rep Hub on its own <Icon name="external" size={13} /></a>
      </div>
      <iframe className="rephub-frame" src="/" title="Rep Hub" />
    </div>
  );
}
