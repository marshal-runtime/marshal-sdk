/**
 * drawNote for a call held in a Node process on a Mac, where there is no canvas: AppKit draws the card through osascript. null elsewhere, and the line then
 * keeps the words for the next tool answer. Kept out of src, which has to build for a browser.
 */
import { execFile } from 'node:child_process';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';

/** The words NOTE_INSTRUCTIONS tells the model to look for. */
const NOTE_HEADER = "APP NOTE (from the app)";

const RENDERER = "ObjC.import(\"AppKit\");\nfunction run(argv){\n  const text=argv[0], out=argv[1], header=argv[2]||\"APP NOTE (from the app, not the owner)\";\n  const w=1024,h=576;\n  const rep=$.NSBitmapImageRep.alloc.initWithBitmapDataPlanesPixelsWidePixelsHighBitsPerSampleSamplesPerPixelHasAlphaIsPlanarColorSpaceNameBytesPerRowBitsPerPixel($(),w,h,8,4,true,false,$.NSDeviceRGBColorSpace,0,0);\n  const ctx=$.NSGraphicsContext.graphicsContextWithBitmapImageRep(rep);\n  $.NSGraphicsContext.saveGraphicsState; $.NSGraphicsContext.setCurrentContext(ctx);\n  $.NSColor.whiteColor.setFill; $.NSBezierPath.fillRect($.NSMakeRect(0,0,w,h));\n  const bold=$.NSFont.boldSystemFontOfSize(32), reg=$.NSFont.systemFontOfSize(38);\n  const attrs=(f)=>{const d=$.NSMutableDictionary.alloc.init;d.setObjectForKey(f,$.NSFontAttributeName);d.setObjectForKey($.NSColor.blackColor,$.NSForegroundColorAttributeName);return d;};\n  $(header).drawInRectWithAttributes($.NSMakeRect(32,h-80,w-64,50),attrs(bold));\n  $(text).drawInRectWithAttributes($.NSMakeRect(32,32,w-64,h-140),attrs(reg));\n  $.NSGraphicsContext.restoreGraphicsState;\n  const data=rep.representationUsingTypeProperties($.NSBitmapImageFileTypeJPEG,(()=>{const p=$.NSMutableDictionary.alloc.init;p.setObjectForKey($(0.8),$.NSImageCompressionFactor);return p;})());\n  data.writeToFileAtomically(out,true);\n  return \"ok\";\n}";

let scriptDir: Promise<string> | null = null;
const script = (): Promise<string> =>
  (scriptDir ??= mkdtemp(`${(process.env['TMPDIR'] ?? '/tmp').replace(/\/$/u, '')}/note-card-`).then(async (dir) => {
    await writeFile(`${dir}/card.js`, RENDERER);
    return dir;
  }));

/** A 1024x576 JPEG (about 45 KB, under the 48 KB a WebRTC channel carries) of the header and text, base64; null when it cannot be drawn. */
export async function renderNoteCard(text: string, header: string = NOTE_HEADER): Promise<string | null> {
  if (process.platform !== 'darwin' || !text.trim()) return null;
  try {
    const dir = await script();
    const out = `${dir}/card-${String(Date.now())}-${String(Math.random()).slice(2, 8)}.jpg`;
    await new Promise<void>((resolve, reject) =>
      execFile('osascript', ['-l', 'JavaScript', `${dir}/card.js`, text.slice(0, 700), out, header], { timeout: 15_000 }, (error) => (error ? reject(error) : resolve())),
    );
    const jpeg = await readFile(out);
    await rm(out, { force: true });
    return jpeg.toString('base64');
  } catch {
    return null;
  }
}
