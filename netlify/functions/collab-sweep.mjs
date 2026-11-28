// Runs every minute with no dependencies. For classes that share a teacher folder, it makes the class owner the
// owner of any file a co-teacher added, refreshes the file list, reads the teacher form and moves posted classwork
// files to the student folder. It uses the class owner's one-time Google grant, so nobody has to be signed in.
import data from './data.js';

export default async () => {
  try { await data.sweepAll(); } catch (e) { console.log('collab sweep failed:', e && e.message); }
  return new Response('ok');
};

export const config = { schedule: '* * * * *' };
