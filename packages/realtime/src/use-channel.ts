// A declared channel, held by a component. Every holder of one topic on the page shares ONE
// membership on the page socket — the page runtime's, reached off the page, never bundled here;
// its `records` land in the store (read them with `useRecord` / `useQuery`), and only `events`
// and presence reach the handlers given here.

import { refuseChannel } from './channel-ref';
import type { ChannelHandlers, ChannelRef, ChannelState } from './client-channels';
import { installedPage } from './page-store';
import { isServerRender, ownedRelease, signalFor } from './reactivity';
import type { PresenceMember } from './sync-protocol';

/**
 * The membership's state, callable, plus its refusal and its release — run by the component's
 * cleanup on its own (`RealtimeInstall.cleanup`); call it to let go sooner, or outside a component.
 */
export type ChannelAccessor = (() => ChannelState) & {
  /** What the node answered when it refused the membership (`failed`); `undefined` otherwise. */
  error(): unknown;
  release(): void;
  [Symbol.dispose](): void;
};

const nothing = (): void => undefined;

/** An empty roster reads as "nobody is here", so a channel that keeps none is refused, not answered. */
function assertRoster({ name, presence }: ChannelRef, asked: string): void {
  if (presence !== false) return;
  refuseChannel(
    name,
    `is declared with presence: false, so nobody is kept as being there and ${asked} has nothing to show`,
    `drop presence: false from '${name}' where it is declared, or drop ${asked}`,
  );
}

/**
 * Takes the `channel()` DECLARATION (any `ChannelRef` — a declaration is one), never a topic
 * string: the declaration is the only thing that may spell a topic (`bun run channel-literals`
 * holds it), so both halves spell it one way.
 */
export function useChannel<K extends string>(
  declared: ChannelRef<K>,
  params: Readonly<Record<K, string>>,
  handlers?: ChannelHandlers,
): ChannelAccessor {
  if (handlers?.onPresence !== undefined) assertRoster(declared, 'onPresence');
  const signal = signalFor('useChannel');
  if (isServerRender()) {
    return Object.assign((): ChannelState => 'joining', {
      error: (): unknown => undefined,
      release: nothing,
      [Symbol.dispose]: nothing,
    });
  }
  const membership = installedPage('useChannel')
    .services.socket('useChannel')
    .holdChannel(declared, params, handlers);
  const [version, setVersion] = signal(0);
  const off = membership.onChange(() => setVersion(version() + 1));
  const read = (): ChannelState => {
    version();
    return membership.state();
  };
  // Read through the same version, so a component rendering the refusal re-renders with it.
  const error = (): unknown => {
    version();
    return membership.error();
  };
  const release = ownedRelease(() => {
    off();
    membership.release();
  });
  return Object.assign(read, { error, release, [Symbol.dispose]: release });
}

/** Who is in a channel's room, as the node's presence set says — one entry per member id. */
export type PresenceAccessor = (() => readonly PresenceMember[]) & {
  release(): void;
  [Symbol.dispose](): void;
};

/**
 * The roster of a channel declared with `events: true`: a `sync` replaces it, `join` / `update`
 * upsert a member, `leave` removes one. It is a membership of the channel like any other — the
 * same one `useChannel` holds, shared on the page — so holding both costs one subscribe. A channel
 * declared with `presence: false` has none to show and is refused, on a server render too.
 */
export function usePresence<K extends string>(
  declared: ChannelRef<K>,
  params: Readonly<Record<K, string>>,
): PresenceAccessor {
  assertRoster(declared, 'usePresence()');
  const signal = signalFor('usePresence');
  if (isServerRender()) {
    return Object.assign((): readonly PresenceMember[] => [], {
      release: nothing,
      [Symbol.dispose]: nothing,
    });
  }
  const [version, setVersion] = signal(0);
  let members = new Map<string, PresenceMember>();
  const membership = installedPage('usePresence')
    .services.socket('usePresence')
    .holdChannel(declared, params, {
      onPresence: (event) => {
        if (event.presence === 'sync') members = new Map();
        for (const member of event.members) {
          if (event.presence === 'leave') members.delete(member.id);
          else members.set(member.id, member);
        }
        setVersion(version() + 1);
      },
    });
  const read = (): readonly PresenceMember[] => {
    version();
    return [...members.values()];
  };
  const release = ownedRelease(membership.release);
  return Object.assign(read, { release, [Symbol.dispose]: release });
}
