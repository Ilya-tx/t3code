import { READ_ALOUD_PREPARE_MAX_CHARS, type ReadAloudPrepareResult } from "@t3tools/contracts";
import { OMITTED_CODE_PLACEHOLDER, omitCodeBlocks } from "@t3tools/shared/readAloud";

/**
 * Text to speak for one finished reply. The cleanup model sees it without code blocks, so code
 * never leaves the machine and cannot push the verdict past the request limit. When cleanup is
 * skipped the whole reply is read as written, not the trimmed text sent for cleanup.
 */
export async function cleanUpReply(
  reply: string,
  cleanup: (text: string) => Promise<ReadAloudPrepareResult>,
): Promise<string> {
  const sent = omitCodeBlocks(reply).slice(0, READ_ALOUD_PREPARE_MAX_CHARS);
  if (sent.replaceAll(OMITTED_CODE_PLACEHOLDER, "").trim().length === 0) return reply;
  const result = await cleanup(sent);
  return result.cleaned ? result.text : reply;
}
