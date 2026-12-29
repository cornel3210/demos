import { z } from "zod";
import { records } from "./persistence";
import type { RecordRow } from "./records";
import { HttpError } from "./http";
import { profileDetailsSchema } from "./profile";
import { storedListingPayload } from "./property-schema";
import { publicListing } from "./property-store";
import type { Conversation, ConversationDetail, Message } from "./types";

type Audit = (action: string, target: string) => void | Promise<void>;
export const messageInput = z.object({
  message: z.string().trim().min(1, "Write a message first.").max(2000),
  clientId: z.uuid(),
}).strict();
const messageSchema = z.object({
  id: z.number(), senderId: z.string(), body: z.string(), createdAt: z.string(),
});
async function summary(row: RecordRow, userId: string): Promise<Conversation> {
  const connection = await records();
  const property = await connection.get("property_listings", { id: row.listing_id });
  const other = await connection.get("users", { id: row.buyer_id === userId ? row.owner_id : row.buyer_id });
  if (!property || !other) throw new HttpError(404, "Conversation not found.");
  const listing = storedListingPayload(JSON.parse(String(property.payload)));
  const profile = profileDetailsSchema.parse(JSON.parse(String(other.profile_details)));
  const messages = await connection.all("messages", { where: { conversation_id: row.id }, order: [["id", "desc"]] });
  const readId = Number(row.buyer_id === userId ? row.buyer_read_id : row.owner_read_id);
  return {
    id: String(row.id), listingId: String(row.listing_id), address: listing.address ?? "Address not provided", mode: listing.mode,
    status: z.enum(["active", "withdrawn"]).parse(property.status), photo: listing.photos[0] ?? "",
    other: { id: String(other.id), name: String(other.name), avatarUrl: profile.avatarUrl },
    lastMessage: String(messages[0]?.body ?? ""), updatedAt: String(row.updated_at),
    unread: messages.filter(message => message.sender_id !== userId && Number(message.id) > readId).length,
  };
}
async function requireParticipant(id: string, userId: string) {
  const row = await (await records()).get("conversations", { id });
  if (!row || (row.buyer_id !== userId && row.owner_id !== userId)) throw new HttpError(404, "Conversation not found.");
  return row;
}
async function insertMessage(conversationId: string, userId: string, input: z.infer<typeof messageInput>, audit: Audit): Promise<number> {
  const connection = await records();
  const retryId = async () => {
    const existing = await connection.get("messages", { client_id: input.clientId });
    if (!existing) return undefined;
    if (existing.conversation_id !== conversationId || existing.sender_id !== userId || existing.body !== input.message) {
      throw new HttpError(409, "This message request was already used with different details.");
    }
    return Number(existing.id);
  };
  const existing = await retryId();
  if (existing !== undefined) return existing;
  const now = new Date().toISOString();
  const result = await connection.insert("messages", { conversation_id: conversationId, sender_id: userId,
    body: input.message, created_at: now, client_id: input.clientId }, true);
  if (!result) {
    const existing = await retryId();
    if (existing === undefined) throw new Error("Conflicting message disappeared during retry.");
    return existing;
  }
  await connection.update("conversations", { id: conversationId }, { updated_at: now });
  await audit("send-message", conversationId);
  return Number(result.id);
}
export async function startConversation(userId: string, listingId: string, input: z.infer<typeof messageInput>, audit: Audit) {
  return (await records()).operation(async connection => {
    const listing = await publicListing(listingId);
    if (!listing?.owner) throw new HttpError(404, "Messaging is available on active community postings.");
    if (listing.owner.id === userId) throw new HttpError(400, "You cannot message yourself about your own property.");
    const now = new Date().toISOString();
    const inserted = await connection.insert("conversations", { id: crypto.randomUUID(), listing_id: listingId,
      buyer_id: userId, owner_id: listing.owner.id, created_at: now, updated_at: now }, true);
    const row = inserted ?? await connection.get("conversations", { listing_id: listingId, buyer_id: userId });
    if (!row) throw new Error("Conversation creation returned no ID.");
    const id = String(row.id);
    await insertMessage(id, userId, input, audit);
    return { id };
  });
}
export async function listConversations(userId: string, page: number) {
  const connection = await records();
  const candidates = [...await connection.all("conversations", { where: { buyer_id: userId } }),
    ...await connection.all("conversations", { where: { owner_id: userId } })]
    .sort((a, b) => String(b.updated_at).localeCompare(String(a.updated_at)) || String(a.id).localeCompare(String(b.id)));
  const available = await Promise.all(candidates.map(row => connection.get("users", { id: row.buyer_id === userId ? row.owner_id : row.buyer_id })));
  const rows = candidates.filter((_, index) => available[index]);
  return { conversations: await Promise.all(rows.slice(page * 20, page * 20 + 20).map(row => summary(row, userId))),
    total: rows.length, page };
}
export async function conversationDetail(id: string, userId: string, before?: number): Promise<ConversationDetail> {
  const row = await requireParticipant(id, userId);
  const connection = await records();
  const messages: Message[] = (await connection.all("messages", {
    where: { conversation_id: id, id: { lt: before ?? Number.MAX_SAFE_INTEGER } }, order: [["id", "desc"]], limit: 50,
  })).map(row => messageSchema.parse({ ...row, senderId: row.sender_id, createdAt: row.created_at })).reverse();
  const older = messages.length > 0 && !!await connection.get("messages", { conversation_id: id, id: { lt: messages[0].id } });
  return { conversation: await summary(row, userId), messages, hasOlder: older };
}
export async function sendMessage(id: string, userId: string, input: z.infer<typeof messageInput>, audit: Audit) {
  return (await records()).operation(async () => {
    await requireParticipant(id, userId);
    return { id: await insertMessage(id, userId, input, audit) };
  });
}
export async function readConversation(id: string, userId: string, throughId: number) {
  await (await records()).operation(async connection => {
    const participant = await requireParticipant(id, userId);
    if (!await connection.get("messages", { conversation_id: id, id: throughId })) {
      throw new HttpError(400, "Read position does not belong to this conversation.");
    }
    const column = participant.buyer_id === userId ? "buyer_read_id" : "owner_read_id";
    await connection.update("conversations", { id }, { [column]: Math.max(Number(participant[column]), throughId) });
  });
}
