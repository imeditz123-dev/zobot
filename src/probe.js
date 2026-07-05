// One-off: dumps real Fanvue responses so you can confirm the field names
// the bot relies on (marked TODO(verify) in fanvue.js / loop.js).
//
//   cd C:\Users\Bhara\Downloads\claude\fanvue-bot
//   node src/probe.js
import { fanvue } from './fanvue.js';

const chats = await fanvue.listChats(1, 3);
console.log('\n=== listChats ===');
console.dir(chats, { depth: 5 });

const list = Array.isArray(chats) ? chats : chats?.data || [];
const first = list[0];
const userUuid = first?.userUuid || first?.user?.uuid || first?.uuid;
if (userUuid) {
  console.log(`\n=== getMessages for ${userUuid} ===`);
  const msgs = await fanvue.getMessages(userUuid, 1, 5);
  console.dir(msgs, { depth: 5 });
} else {
  console.log('No chats found to probe messages.');
}

// --- Vault ---
try {
  console.log('\n=== listVaultFolders ===');
  const folders = await fanvue.listVaultFolders(1, 5);
  console.dir(folders, { depth: 6 });

  const flist = Array.isArray(folders) ? folders : folders?.data || [];
  const folderName = flist[0]?.name || flist[0]?.folderName || flist[0]?.uuid;
  if (folderName) {
    console.log(`\n=== listVaultMedia for folder "${folderName}" ===`);
    const media = await fanvue.listVaultMedia(folderName, 1, 3);
    console.dir(media, { depth: 6 });

    const mlist = Array.isArray(media) ? media : media?.data || [];
    const mediaUuid = mlist[0]?.uuid;
    if (mediaUuid) {
      console.log(`\n=== getMedia for ${mediaUuid} (used for previews) ===`);
      console.dir(await fanvue.getMedia(mediaUuid), { depth: 6 });
    }
  } else {
    console.log('No vault folders found to probe media.');
  }
} catch (e) {
  console.log('Vault probe failed:', e.message);
}
