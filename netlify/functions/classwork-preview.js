// Serves the classwork-page picture that the teacher form shows. The address carries a key only the server can make.
const data = require('./data.js');
exports.handler = async (event) => {
  const q = event.queryStringParameters || {};
  let png = null;
  try { png = await data.cwPreview(q.c, q.t); } catch (e) { console.log('preview failed:', e && e.message); }
  if (!png) return { statusCode: 404, headers: { 'Content-Type': 'text/plain' }, body: 'Not found' };
  return { statusCode: 200, headers: { 'Content-Type': 'image/png', 'Cache-Control': 'public, max-age=30' }, body: Buffer.from(png).toString('base64'), isBase64Encoded: true };
};
