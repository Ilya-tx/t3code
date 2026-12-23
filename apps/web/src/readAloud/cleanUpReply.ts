import {
  READ_ALOUD_PREPARE_MAX_CHARS,
  type ReadAloudPrepareResult,
} from "@t3tools/contracts/liveVoiceReadAloud";
import { OMITTED_CODE_PLACEHOLDER, omitCodeBlocks } from "@t3tools/shared/readAloud";

/**
 * Speakable prose for one finished reply, or null to read the reply as written. The cleanup model
 * sees it without code blocks, so code never leaves the machine and cannot push the verdict past
 * the request limit. When cleanup is skipped the whole reply is read, not the trimmed text sent.
 */
export async function cleanUpReply(
  reply: string,
  cleanup: (text: string) => Promise<ReadAloudPrepareResult>,
): Promise<string | null> {
  const sent = omitCodeBlocks(reply).slice(0, READ_ALOUD_PREPARE_MAX_CHARS);
  if (sent.replaceAll(OMITTED_CODE_PLACEHOLDER, "").trim().length === 0) return null;
  const result = await cleanup(sent);
  return result.cleaned ? result.text : null;
}
