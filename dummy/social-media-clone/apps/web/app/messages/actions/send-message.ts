// Sending a message. An `action`, not a mutator: a sent message is not convergent — replaying it
// produces a SECOND message, because two identical lines a second apart are a real thing a person
// does. Nothing here may be replayed by a rebase, so there is no local twin to write. What tells a
// second line from a double click is the form key the thread's page carries (`useFormKey`).
//
// `t` comes from @ultimat3/action, not @ultimat3/schema: an action file imports one package.

import { BODY_MAX } from '@social-media-clone/domain';
import { action, t } from '@ultimat3/action';
import { actorOf } from '@ultimat3/core';
import * as notifications from '../../notifications/repo';
import { messageSend } from '../policy';
import * as repo from '../repo';

export const sendMessage = action({
  input: t.object({
    conversationId: t.uuid,
    // Bounded, but NOT trimmed or minimum-length checked here: `messages.message_body_present` is
    // the one declaration of "a message has something in it", enforced in the app on every write
    // and as a Postgres CHECK. A `min(1)` here would be a second, weaker copy that passes for a
    // body of three spaces.
    body: t.string.max(BODY_MAX),
    // An id the caller minted, so a send repeated under it is one message: the primary key keeps
    // the first. The composer sent one until it carried a form key, and a page opened before that
    // still does.
    id: t.optional(t.uuid),
  }),
  output: t.object({
    id: t.uuid,
    conversationId: t.uuid,
    authorId: t.uuid,
    body: t.string,
    createdAt: t.date,
  }),
  policy: messageSend,
  // The membership fact, loaded once, after the input parse and before the guard. The predicate
  // stays synchronous; this is the async half authz is not allowed to have.
  async row({ input }) {
    return repo.threadRowOf(input.conversationId);
  },
  mcp: { expose: true, description: 'Send a message to a conversation the actor is already in' },
  // The thread's composer is a native form: the browser lands back on the thread with its message
  // in it. A refusal goes back to the thread too (the `Referer`), whose `load` reads the code.
  native: { success: (message) => `/messages/${message.conversationId}`, echo: ['body'] },
  async handle({ input, ctx }) {
    // `messageSend` refused a null actor before this ran (`can()` answers X_UNAUTHENTICATED for
    // one), so this is a real member of the thread and not the anonymous placeholder.
    const author = actorOf(ctx);
    const authorId = author?.id ?? '';
    const line = { conversationId: input.conversationId, authorId, body: input.body };
    if (input.id !== undefined) {
      const written = await repo.insertMessageOnce({ ...line, id: input.id });
      const held = written ?? (await repo.messageById(input.id));
      // The same line under its own id was sent already: answered as sent, and nobody told twice.
      if (written === null && held !== null && isSame(held, line)) return held;
      if (written !== null) {
        await notifyOthers(input.conversationId, authorId, written.id);
        return written;
      }
      // The id is somebody else's, or a composer the browser brought back with new words in it: a
      // new message, under an id of its own.
    }
    const message = await repo.insertMessage(line);
    await notifyOthers(input.conversationId, authorId, message.id);
    return message;
  },
});

const isSame = (held: repo.Message, line: repo.NewMessage): boolean =>
  held.conversationId === line.conversationId &&
  held.authorId === line.authorId &&
  held.body === line.body;

/**
 * One notification per other participant, in ONE statement. The row is the fact and the badge
 * counts rows, so the shape is the same whether this runs here or in a job — but the loop that
 * awaited an insert per member made a message to a full 100-person conversation 99 sequential
 * round trips inside the request that sent it, and the person waiting for those was the sender.
 */
async function notifyOthers(
  conversationId: string,
  authorId: string,
  messageId: string,
): Promise<void> {
  const members = await repo.membersOf(conversationId);
  await notifications.insertNotifications(
    members
      .filter((member) => member.userId !== authorId)
      .map((member) => ({
        userId: member.userId,
        kind: 'message' as const,
        actorId: authorId,
        subjectId: messageId,
      })),
  );
}
