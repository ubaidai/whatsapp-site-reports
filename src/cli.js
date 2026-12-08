// Local demo without WhatsApp. Each call is one inbound message from a foreman.
//
//   npm run demo -- --text "Elm Road, six lads on site..."   typed update
//   npm run demo -- --audio fixtures/note.ogg                 voice note (needs GROQ_API_KEY or OPENAI_API_KEY)
//   npm run demo -- --text OK                                 approve the pending draft
//   add --from whatsapp:+447700900456 to act as another team member
import { parseArgs } from "node:util";
import { handleMessage } from "./conversation.js";
import { transcribe } from "./transcribe.js";

const { values } = parseArgs({
  options: {
    text: { type: "string" },
    audio: { type: "string" },
    from: { type: "string", default: "whatsapp:+447700900123" },
  },
});

if (!values.text && !values.audio) {
  console.error('Usage: npm run demo -- --text "<site update>" | --audio <file> [--from whatsapp:+44...]');
  process.exit(1);
}

const transcript = values.audio ? await transcribe(values.audio) : values.text;
if (values.audio) console.log(`🎙️  Transcript: ${transcript}\n`);

for (const reply of await handleMessage({ sender: values.from, transcript })) {
  console.log(`💬 ${reply.text}`);
  if (reply.pdfPath) console.log(`📎 ${reply.pdfPath}`);
  console.log();
}
