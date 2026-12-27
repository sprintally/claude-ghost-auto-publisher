import express from "express";
import Anthropic from "@anthropic-ai/sdk";
import Database from "better-sqlite3";
import cron from "node-cron";
import dotenv from "dotenv";
import crypto from "node:crypto";

dotenv.config();
const required = ["GHOST_URL", "GHOST_ADMIN_API_KEY", "ANTHROPIC_API_KEY", "DASHBOARD_PASSWORD"];
for (const key of required) {
  if (!process.env[key] || /^(your_|replace_)/i.test(process.env[key])) {
    console.error(`Set ${key} in .env before starting.`); process.exit(1);
  }
}
const app = express();
const anthropic = new Anthropic({ apiKey: process.env.ANTHROPIC_API_KEY });
const db = new Database("publisher.sqlite");
db.pragma("journal_mode = WAL");
db.exec(`
CREATE TABLE IF NOT EXISTS topics(id INTEGER PRIMARY KEY AUTOINCREMENT, topic TEXT NOT NULL, category TEXT DEFAULT '', enabled INTEGER DEFAULT 1, created_at TEXT DEFAULT CURRENT_TIMESTAMP);
CREATE TABLE IF NOT EXISTS logs(id INTEGER PRIMARY KEY AUTOINCREMENT, topic TEXT, title TEXT, status TEXT, ghost_url TEXT, sources TEXT, message TEXT, created_at TEXT DEFAULT CURRENT_TIMESTAMP);
CREATE TABLE IF NOT EXISTS daily_counts(day TEXT PRIMARY KEY, count INTEGER NOT NULL DEFAULT 0);
CREATE TABLE IF NOT EXISTS generation_queue(day TEXT NOT NULL, topic_id INTEGER NOT NULL, PRIMARY KEY(day, topic_id));
`);
app.use(express.json({limit:"1mb"}));

// Constant-time HTTP Basic Authentication for the small admin dashboard/API.
app.use((req,res,next)=>{
  const [scheme, encoded] = (req.headers.authorization || "").split(" ");
  if (scheme === "Basic" && encoded) {
    const decoded = Buffer.from(encoded,"base64").toString();
    const cut = decoded.indexOf(":");
    const user = decoded.slice(0,cut), pass = decoded.slice(cut+1);
    const equal=(a,b)=>{const x=Buffer.from(a),y=Buffer.from(b);return x.length===y.length&&crypto.timingSafeEqual(x,y);};
    if(equal(user,process.env.DASHBOARD_USER||"admin")&&equal(pass,process.env.DASHBOARD_PASSWORD)) return next();
  }
  res.set("WWW-Authenticate",'Basic realm="Claude Ghost Auto Publisher"');
  res.status(401).send("Authentication required");
});
app.use(express.static("public"));

function ghostToken(){
  const [id,secret]=process.env.GHOST_ADMIN_API_KEY.split(":");
  if(!id||!secret) throw new Error("Ghost Admin API key must have id:secret format.");
  const now=Math.floor(Date.now()/1000);
  const h=Buffer.from(JSON.stringify({alg:"HS256",typ:"JWT",kid:id})).toString("base64url");
  const p=Buffer.from(JSON.stringify({iat:now,exp:now+300,aud:"/admin/"})).toString("base64url");
  const input=`${h}.${p}`;
  const sig=crypto.createHmac("sha256",Buffer.from(secret,"hex")).update(input).digest("base64url");
  return `${input}.${sig}`;
}
async function ghost(path, options={}){
  const base=process.env.GHOST_URL.replace(/\/$/,"");
  const response=await fetch(`${base}/ghost/api/admin/${path}`,{...options,headers:{Authorization:`Ghost ${ghostToken()}`,"Content-Type":"application/json","Accept-Version":process.env.GHOST_API_VERSION||"v5.0",...(options.headers||{})}});
  const body=await response.json().catch(()=>({}));
  if(!response.ok) throw new Error(body.errors?.[0]?.message||`Ghost API returned ${response.status}`);
  return body;
}
const today=()=>new Intl.DateTimeFormat("en-CA",{timeZone:process.env.TIMEZONE||"Asia/Kolkata",year:"numeric",month:"2-digit",day:"2-digit"}).format(new Date());
function countToday(){return db.prepare("SELECT count FROM daily_counts WHERE day=?").get(today())?.count||0;}
function reserveDailySlot(){
  const day=today(), cap=Math.max(1,Math.min(10,Number(process.env.DAILY_DRAFT_LIMIT||10)));
  const tx=db.transaction(()=>{
    const current=db.prepare("SELECT count FROM daily_counts WHERE day=?").get(day)?.count||0;
    if(current>=cap) return false;
    db.prepare("INSERT INTO daily_counts(day,count) VALUES(?,1) ON CONFLICT(day) DO UPDATE SET count=count+1").run(day);
    return true;
  });
  return tx();
}
function addLog(topic,title,status,url,sources,message){db.prepare("INSERT INTO logs(topic,title,status,ghost_url,sources,message) VALUES(?,?,?,?,?,?)").run(topic,title||"",status,url||"",JSON.stringify(sources||[]),message||"");}

async function researchTopic(topic, category){
  // Anthropic server-side web search tool. Claude returns source citations in its response blocks.
  const response=await anthropic.messages.create({
    model:process.env.CLAUDE_MODEL||"claude-sonnet-5-5",
    max_tokens:5000,
    tools:[{type:"web_search_20250305",name:"web_search",max_uses:6}],
    messages:[{role:"user",content:`Research this article topic using current web sources: ${topic}. Category: ${category||"General"}. Prioritize primary and authoritative sources, prefer recently updated sources for time-sensitive details, and distinguish publication dates from event dates. Do not write the article yet. Return a concise research brief with key verified facts, caveats, dates, and a list of sources with exact URLs, page titles, publishers, and publication/update dates when visible. Never invent URLs or sources.`}]
  });
  const text=response.content.filter(x=>x.type==="text").map(x=>x.text).join("\n");
  const sources=[];
  for(const block of response.content){
    if(block.type==="text" && Array.isArray(block.citations)){
      for(const c of block.citations){
        if(c.url) sources.push({url:c.url,title:c.title||"",cited_text:c.cited_text||""});
      }
    }
  }
  const unique=[...new Map(sources.map(s=>[s.url,s])).values()];
  if(!text.trim()) throw new Error("Research step returned no text.");
  return {brief:text,sources:unique};
}
async function writeArticle(topic,category,research){
  const words=Math.max(500,Math.min(4000,Number(process.env.WORDS_PER_ARTICLE||1400)));
  const response=await anthropic.messages.create({
    model:process.env.CLAUDE_MODEL||"claude-sonnet-5-5",max_tokens:7000,
    messages:[{role:"user",content:`Write an original, useful article based on the research below.
Topic: ${topic}\nCategory: ${category||"General"}\nTarget length: about ${words} words.
Research brief:\n${research.brief}\nResearch source URLs:\n${research.sources.map(s=>s.url).join("\n")||"No structured citation URLs were extracted; do not fabricate citations."}
Return ONLY valid JSON: {"title":"...","html":"...","excerpt":"...","meta_title":"...","meta_description":"...","slug":"...","tags":["..."],"sources":[{"url":"...","title":"..."}]}
Rules: Use clear English and semantic HTML only (h2,h3,p,ul,ol,li,blockquote,strong,em,a). Include source links naturally where relevant, and list sources as supplied only. Do not invent facts, quotations, statistics, credentials, research, or experience. For changing facts, use explicit dates and qualify uncertainty. Distinguish event dates from article publication dates. No Markdown fences.`}]
  });
  const raw=response.content.filter(x=>x.type==="text").map(x=>x.text).join("");
  const article=JSON.parse(raw.replace(/^```(?:json)?\s*/i,"").replace(/\s*```$/,""));
  for(const field of ["title","html","excerpt","meta_title","meta_description"]) if(!article[field]) throw new Error(`Article output missing ${field}`);
  return article;
}
async function makeDraft(row,{manual=false}={}){
  if(!reserveDailySlot()) throw new Error(`Daily draft limit reached (${process.env.DAILY_DRAFT_LIMIT||10}).`);
  try{
    const research=await researchTopic(row.topic,row.category);
    const article=await writeArticle(row.topic,row.category,research);
    const slug=String(article.slug||article.title.toLowerCase().replace(/[^a-z0-9]+/g,"-").replace(/^-|-$/g,"")).slice(0,190);
    const duplicate=await ghost(`posts/?filter=slug:${encodeURIComponent(slug)}&limit=1`);
    if(duplicate.posts?.length){addLog(row.topic,article.title,"skipped",duplicate.posts[0].url,research.sources,"Duplicate slug exists; no post created.");return {skipped:true,title:article.title};}
    const sources=[...new Map([...research.sources,...(Array.isArray(article.sources)?article.sources:[])].filter(s=>s.url).map(s=>[s.url,s])).values()];
    const sourceHtml=sources.length?`<hr><h2>Sources</h2><ul>${sources.map(s=>`<li><a href="${escapeAttr(s.url)}" rel="noopener noreferrer">${escapeHtml(s.title||s.url)}</a></li>`).join("")}</ul>`:"";
    const payload={title:article.title,slug,html:article.html+sourceHtml,excerpt:article.excerpt,status:"draft",tags:(article.tags||[]).slice(0,6).map(name=>({name:String(name).slice(0,191)})),meta_title:article.meta_title,meta_description:article.meta_description};
    const created=await ghost("posts/?source=html",{method:"POST",body:JSON.stringify({posts:[payload]})});
    const post=created.posts?.[0];
    addLog(row.topic,article.title,"draft",post?.url||"",sources,"Draft saved for editorial review.");
    return {title:article.title,status:"draft",url:post?.url||"",sources};
  }catch(error){addLog(row.topic,"","error","",[],error.message);throw error;}
}
function escapeHtml(s){return String(s).replace(/[&<>"']/g,c=>({"&":"&amp;","<":"&lt;",">":"&gt;",'"':"&quot;","'":"&#39;"}[c]));}
function escapeAttr(s){return escapeHtml(s).replace(/`/g,"&#96;");}

app.get("/api/topics",(req,res)=>res.json(db.prepare("SELECT * FROM topics ORDER BY id DESC").all()));
app.post("/api/topics",(req,res)=>{const topic=String(req.body.topic||"").trim(),category=String(req.body.category||"").trim();if(!topic)return res.status(400).json({error:"Topic is required"});const r=db.prepare("INSERT INTO topics(topic,category) VALUES(?,?)").run(topic,category);res.json({id:r.lastInsertRowid});});
app.patch("/api/topics/:id",(req,res)=>{db.prepare("UPDATE topics SET enabled=? WHERE id=?").run(req.body.enabled?1:0,req.params.id);res.json({ok:true});});
app.delete("/api/topics/:id",(req,res)=>{db.prepare("DELETE FROM topics WHERE id=?").run(req.params.id);res.json({ok:true});});
app.get("/api/logs",(req,res)=>res.json(db.prepare("SELECT * FROM logs ORDER BY id DESC LIMIT 100").all().map(x=>({...x,sources:JSON.parse(x.sources||"[]")}))));
app.get("/api/status",(req,res)=>res.json({today:today(),draftsToday:countToday(),dailyLimit:Math.min(10,Number(process.env.DAILY_DRAFT_LIMIT||10)),status:"draft-only",research:"enabled"}));
app.post("/api/generate/:id",async(req,res)=>{const row=db.prepare("SELECT * FROM topics WHERE id=?").get(req.params.id);if(!row)return res.status(404).json({error:"Topic not found"});try{res.json(await makeDraft(row,{manual:true}));}catch(e){res.status(500).json({error:e.message});}});
app.post("/api/run",async(req,res)=>{const row=db.prepare("SELECT * FROM topics WHERE enabled=1 ORDER BY id ASC LIMIT 1").get();if(!row)return res.status(400).json({error:"Add and enable at least one topic"});try{res.json(await makeDraft(row));}catch(e){res.status(500).json({error:e.message});}});
app.get("/api/health",async(req,res)=>{try{const x=await ghost("site/");res.json({ok:true,ghost:x.site?.[0]?.title||"Connected"});}catch(e){res.status(500).json({ok:false,error:e.message});}});

const expression=process.env.PUBLISH_CRON||"0 8 * * *";
if(!cron.validate(expression)) throw new Error("Invalid PUBLISH_CRON expression");
cron.schedule(expression,async()=>{
  const max=Math.min(10,Number(process.env.DAILY_DRAFT_LIMIT||10));
  // Run up to remaining daily quota. Generate sequentially to control API spend and Ghost load.
  while(countToday()<max){
    const row=db.prepare("SELECT * FROM topics WHERE enabled=1 AND id NOT IN (SELECT topic_id FROM generation_queue WHERE day=?) ORDER BY id ASC LIMIT 1").get(today());
    if(!row) break;
    db.prepare("INSERT OR IGNORE INTO generation_queue(day,topic_id) VALUES(?,?)").run(today(),row.id);
    try{await makeDraft(row);}catch(e){console.error("Scheduled article failed:",e.message);break;}
  }
},{timezone:process.env.TIMEZONE||"Asia/Kolkata"});
const port=Number(process.env.PORT||3030);
app.listen(port,()=>console.log(`Claude Ghost Auto Publisher v2 listening on :${port}`));
