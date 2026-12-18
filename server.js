const express = require("express");
const multer = require("multer");
const crypto = require("crypto");
const fs = require("fs");
const path = require("path");
const { DatabaseSync } = require("node:sqlite");
const asn1js = require("asn1js");
const pkijs = require("pkijs");
const PDFDocument = require("pdfkit");

const app = express();
const port = process.env.PORT || 4173;
const db = new DatabaseSync(path.join(__dirname, "ncis.sqlite"));

db.exec(`
  PRAGMA foreign_keys = ON;
  CREATE TABLE IF NOT EXISTS users (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    person_type TEXT NOT NULL,
    login TEXT UNIQUE NOT NULL,
    password_hash TEXT NOT NULL,
    name TEXT NOT NULL,
    role TEXT NOT NULL
  );
  CREATE TABLE IF NOT EXISTS customers (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    name TEXT NOT NULL,
    bin TEXT NOT NULL,
    active INTEGER DEFAULT 1
  );
  CREATE TABLE IF NOT EXISTS executors (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    name TEXT NOT NULL,
    license_no TEXT NOT NULL,
    active INTEGER DEFAULT 1
  );
  CREATE TABLE IF NOT EXISTS applications (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    number TEXT UNIQUE NOT NULL,
    object_name TEXT NOT NULL,
    customer_id INTEGER NOT NULL,
    executor_id INTEGER NOT NULL,
    expertise_type TEXT NOT NULL,
    status TEXT NOT NULL,
    created_at TEXT NOT NULL,
    FOREIGN KEY(customer_id) REFERENCES customers(id),
    FOREIGN KEY(executor_id) REFERENCES executors(id)
  );
  CREATE TABLE IF NOT EXISTS documents (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    application_id INTEGER,
    type TEXT NOT NULL,
    name TEXT NOT NULL,
    original_name TEXT NOT NULL,
    file_path TEXT NOT NULL,
    checksum TEXT NOT NULL,
    status TEXT NOT NULL,
    created_at TEXT NOT NULL,
    FOREIGN KEY(application_id) REFERENCES applications(id)
  );
  CREATE TABLE IF NOT EXISTS audit_log (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    action TEXT NOT NULL,
    entity TEXT NOT NULL,
    entity_id TEXT,
    details TEXT,
    created_at TEXT NOT NULL
  );
  CREATE TABLE IF NOT EXISTS eds_signatures (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    document_id INTEGER,
    login TEXT NOT NULL,
    cms_signature TEXT NOT NULL,
    challenge TEXT NOT NULL,
    created_at TEXT NOT NULL,
    FOREIGN KEY(document_id) REFERENCES documents(id)
  );
  CREATE TABLE IF NOT EXISTS support_tickets (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    requester_key TEXT NOT NULL,
    requester_name TEXT NOT NULL,
    subject TEXT NOT NULL,
    status TEXT NOT NULL DEFAULT 'open',
    created_at TEXT NOT NULL,
    updated_at TEXT NOT NULL
  );
  CREATE TABLE IF NOT EXISTS chat_messages (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    channel_type TEXT NOT NULL,
    channel_id INTEGER NOT NULL,
    sender_key TEXT NOT NULL,
    sender_name TEXT NOT NULL,
    sender_role TEXT NOT NULL,
    body TEXT NOT NULL DEFAULT '',
    created_at TEXT NOT NULL
  );
  CREATE TABLE IF NOT EXISTS chat_attachments (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    message_id INTEGER NOT NULL,
    original_name TEXT NOT NULL,
    file_name TEXT NOT NULL,
    mime_type TEXT NOT NULL,
    size INTEGER NOT NULL,
    FOREIGN KEY(message_id) REFERENCES chat_messages(id) ON DELETE CASCADE
  );
`);

const seed = db.prepare("SELECT COUNT(*) AS count FROM users").get();
if (seed.count === 0) {
  db.prepare("INSERT INTO users(person_type,login,password_hash,name,role) VALUES(?,?,?,?,?)")
    .run("company","850101300123","","Арман Отарбаев","administrator");
  [["ТОО «QAZ BUILD»","210840012345"],["АО «СтройИнвест»","180540019876"],["ТОО «ГрадПроект»","160640011234"]]
    .forEach(v=>db.prepare("INSERT INTO customers(name,bin) VALUES(?,?)").run(...v));
  [["ТОО «Expert Engineering»","ЭЛ №00142"],["Qazaq Expert Group","ЭЛ №00087"],["ТОО «СТРОЙЭКСПЕРТ»","ЭЛ №00119"]]
    .forEach(v=>db.prepare("INSERT INTO executors(name,license_no) VALUES(?,?)").run(...v));
  const seedApps = [
    ["З-2026-1842","ЖК «Alatau Park»",1,1,"Комплексная вневедомственная экспертиза","review","2026-12-11"],
    ["З-2026-1841","ТЦ «Esentai Mall»",2,2,"Экспертиза проектной документации","contract","2026-12-10"],
    ["З-2026-1839","БЦ «Qazaq Business Hub»",3,1,"Комплексная вневедомственная экспертиза","work","2026-12-09"]
  ];
  seedApps.forEach(v=>db.prepare("INSERT INTO applications(number,object_name,customer_id,executor_id,expertise_type,status,created_at) VALUES(?,?,?,?,?,?,?)").run(...v));
}
db.prepare("UPDATE users SET name=? WHERE login=?").run("Арман Отарбаев","850101300123");
db.prepare("DELETE FROM users WHERE login=? AND role=?").run("support","support");

app.use(express.json({ limit:"20mb" }));
app.get("/vendor/ncalayer-client.js",(req,res)=>res.sendFile(path.join(__dirname,"node_modules","ncalayer-js-client","ncalayer-client.js")));
app.use("/uploads",(req,res)=>res.sendStatus(404));
app.use(express.static(__dirname));

fs.mkdirSync(path.join(__dirname, "uploads"), { recursive:true });
const upload = multer({ dest:path.join(__dirname,"uploads"), limits:{ fileSize:100*1024*1024 } });
const chatTempDir=path.join(__dirname,"uploads","chat-temp");
const chatFilesDir=path.join(__dirname,"uploads","chat-files");
fs.mkdirSync(chatTempDir,{recursive:true});
fs.mkdirSync(chatFilesDir,{recursive:true});
const chatUpload=multer({dest:chatTempDir,limits:{fileSize:100*1024*1024,files:10}});
const sessions = new Map();
const edsChallenges = new Map();

function audit(action,entity,entityId,details=""){ db.prepare("INSERT INTO audit_log(action,entity,entity_id,details,created_at) VALUES(?,?,?,?,?)").run(action,entity,String(entityId||""),details,new Date().toISOString()); }
function requireAuth(req,res,next){ const token=req.headers.authorization?.replace("Bearer ",""); if(!token||!sessions.has(token)) return res.status(401).json({error:"Требуется авторизация"}); req.user=sessions.get(token); next(); }
function userKey(user){ return `${user.role}:${user.participantId||user.login||user.id||"unknown"}`; }
function mayAccessApplication(user,application){
  if(!application)return false;
  if(user.role==="support"||user.role==="administrator")return true;
  if(user.role==="customer")return Number(application.customer_id)===Number(user.participantId);
  if(user.role==="executor")return Number(application.executor_id)===Number(user.participantId);
  return false;
}
function mayAccessTicket(user,ticket){
  return user.role==="support"||userKey(user)===ticket.requester_key;
}
function getSupportBotTicket(user){
  let ticket=db.prepare("SELECT * FROM support_tickets WHERE requester_key=? AND subject=?")
    .get(userKey(user),"Чат с ботом техподдержки");
  if(!ticket){
    const now=new Date().toISOString();
    const result=db.prepare("INSERT INTO support_tickets(requester_key,requester_name,subject,status,created_at,updated_at) VALUES(?,?,?,'open',?,?)")
      .run(userKey(user),user.name,"Чат с ботом техподдержки",now,now);
    ticket=db.prepare("SELECT * FROM support_tickets WHERE id=?").get(result.lastInsertRowid);
  }
  if(!db.prepare("SELECT 1 FROM chat_messages WHERE channel_type='support' AND channel_id=? LIMIT 1").get(ticket.id)){
    saveChatMessage("support",ticket.id,{name:"Бот техподдержки",role:"support",login:"built-in"}, "Здравствуйте! Я бот техподдержки. Опишите проблему или выберите тему ниже: вход/ЭЦП, загрузка файлов или чаты.", []);
  }
  return ticket;
}
function supportBotReply(body,hasFiles){
  const text=String(body||"").toLowerCase();
  if(!text&&hasFiles)return "Файл получил. Напишите, пожалуйста, что именно не работает и на каком шаге.";
  if(/ncalayer|эцп|подпис|сертификат/.test(text))return "Проверьте, что NCALayer запущен, браузеру разрешено подключение, а сертификат доступен. Затем обновите страницу и повторите вход или подписание. Если ошибка останется, пришлите её текст и снимок экрана.";
  if(/файл|загруз|влож|фото|видео|gif|гиф/.test(text))return "В чате можно прикрепить фото, видео, GIF и другие файлы. Проверьте размер файла (до 100 МБ) и попробуйте загрузить его ещё раз. Если не получится, пришлите сюда файл и текст ошибки.";
  if(/чат|сообщен|переписк/.test(text))return "Переписка по заявке доступна участникам этой заявки. Проверьте, что выбрана нужная заявка, затем обновите страницу. Вложения можно скачать из сообщения.";
  if(/вход|авторизац|парол|бин|иин/.test(text))return "Для входа выберите тип участника и войдите по ЭЦП через NCALayer. Проверьте ИИН/БИН и доступность сертификата. Если вход не удаётся, опишите сообщение об ошибке.";
  return "Понял. Опишите, пожалуйста, что вы делали, что ожидали увидеть и какой текст ошибки появился. Можно приложить фото, видео или файл.";
}
function chatMessageRows(channelType,channelId){
  return db.prepare(`
    SELECT m.*, a.id attachment_id, a.original_name attachment_name, a.mime_type attachment_type, a.size attachment_size
    FROM chat_messages m LEFT JOIN chat_attachments a ON a.message_id=m.id
    WHERE m.channel_type=? AND m.channel_id=? ORDER BY m.id, a.id
  `).all(channelType,channelId);
}
function chatMessageView(rows){
  const messages=[];
  for(const row of rows){
    let message=messages[messages.length-1];
    if(!message||message.id!==row.id){
      message={id:row.id,sender_name:row.sender_name,sender_role:row.sender_role,body:row.body,created_at:row.created_at,attachments:[]};
      messages.push(message);
    }
    if(row.attachment_id)message.attachments.push({id:row.attachment_id,name:row.attachment_name,type:row.attachment_type,size:row.attachment_size});
  }
  return messages;
}
function saveChatMessage(channelType,channelId,user,body,files){
  const text=String(body||"").trim();
  if(!text&&files.length===0)throw new Error("Добавьте текст или файл");
  const now=new Date().toISOString();
  const result=db.prepare("INSERT INTO chat_messages(channel_type,channel_id,sender_key,sender_name,sender_role,body,created_at) VALUES(?,?,?,?,?,?,?)")
    .run(channelType,channelId,userKey(user),user.name,user.role,text,now);
  for(const file of files){
    const storedName=`${crypto.randomUUID()}${path.extname(file.originalname).slice(0,20)}`;
    fs.renameSync(file.path,path.join(chatFilesDir,storedName));
    db.prepare("INSERT INTO chat_attachments(message_id,original_name,file_name,mime_type,size) VALUES(?,?,?,?,?)")
      .run(result.lastInsertRowid,path.basename(file.originalname),storedName,file.mimetype||"application/octet-stream",file.size);
  }
  return result.lastInsertRowid;
}
function cleanChatUploads(files=[]){for(const file of files){if(fs.existsSync(file.path))fs.unlinkSync(file.path);}}

function verifyCmsEnvelope(cmsBase64){
  if(!cmsBase64 || typeof cmsBase64!== "string") throw new Error("Подпись ЭЦП отсутствует");
  let normalized=cmsBase64.trim();
  normalized=normalized.replace(/^-----BEGIN[^-]*-----[\r\n]*/,"").replace(/-----END[^-]*-----[\r\n]*$/,"");
  normalized=normalized.replace(/\s+/g,"").replace(/-/g,"+").replace(/_/g,"/");
  normalized += "=".repeat((4-normalized.length%4)%4);
  let cmsDer;
  try { cmsDer=Buffer.from(normalized,"base64"); } catch { throw new Error("Подпись ЭЦП повреждена"); }
  if(cmsDer.length<32) throw new Error("Подпись ЭЦП не содержит CMS-структуру");
  let parsed;
  try { parsed=asn1js.fromBER(new Uint8Array(cmsDer).buffer); } catch { throw new Error("CMS-подпись не может быть прочитана"); }
  if(parsed.offset<=0 || parsed.offset!==cmsDer.length) throw new Error("Неверный формат подписи ЭЦП");
  if(!(parsed.result instanceof asn1js.Sequence)) throw new Error("Неверный формат подписи ЭЦП");
  try {
    const cms=new pkijs.ContentInfo({schema:parsed.result});
    if(cms.contentType && cms.contentType!== "1.2.840.113549.1.7.2") throw new Error("Неверный тип CMS");
  } catch(error) { throw new Error(error.message||"CMS-подпись недействительна"); }
  return true;
}

function buildContractPdf(contract,application){
  const fontPath=process.platform==="win32"
    ?path.join(process.env.WINDIR||"C:\\Windows","Fonts","arial.ttf")
    :"/usr/share/fonts/truetype/dejavu/DejaVuSans.ttf";
  const boldFontPath=process.platform==="win32"
    ?path.join(process.env.WINDIR||"C:\\Windows","Fonts","arialbd.ttf")
    :"/usr/share/fonts/truetype/dejavu/DejaVuSans-Bold.ttf";
  if(!fs.existsSync(fontPath))throw new Error(`Не найден шрифт с поддержкой казахского языка: ${fontPath}`);
  if(!fs.existsSync(boldFontPath))throw new Error(`Не найден полужирный шрифт с поддержкой казахского языка: ${boldFontPath}`);
  const doc=new PDFDocument({size:"A4",margins:{top:56,bottom:56,left:56,right:56},info:{Title:`Договор ${application.number}`,Language:"kk-RU"}});
  doc.font(fontPath).fontSize(11).fillColor("#222");
  const chunks=[];
  doc.on("data",chunk=>chunks.push(chunk));
  const complete=new Promise((resolve,reject)=>{
    doc.on("end",()=>resolve(Buffer.concat(chunks)));
    doc.on("error",reject);
  });
  const paragraph=(text,options={})=>doc.fontSize(options.size||11).font(options.bold?boldFontPath:fontPath).text(text,{align:options.align||"left",lineGap:4,paragraphGap:8});
  const heading=(text)=>{doc.moveDown(0.7);paragraph(text,{bold:true,size:12});doc.moveDown(0.2);};
  const partyInfo=`Тапсырыс беруші: ${application.customer_name}, БСН ${application.customer_bin}.\nОрындаушы: ${application.executor_name}, лицензия ${application.executor_license}.`;
  const russianPartyInfo=`Заказчик: ${application.customer_name}, БИН ${application.customer_bin}.\nИсполнитель: ${application.executor_name}, лицензия ${application.executor_license}.`;

  paragraph("ҚЫЗМЕТ КӨРСЕТУ ТУРАЛЫ ШАРТ",{bold:true,size:16,align:"center"});
  paragraph(`${contract.city} қаласы · ${contract.contractDate}`);
  paragraph(`Шарт № ${contract.number}`);
  paragraph(partyInfo);
  heading("1. Шарттың мәні");
  paragraph(`Орындаушы "${application.object_name}" объектісі бойынша "${contract.subjectKk}" қызметін көрсетеді, ал Тапсырыс беруші көрсетілген қызметті қабылдап, ақысын төлейді.`);
  heading("2. Тараптардың міндеттері");
  paragraph("Орындаушы қызметті келісілген мерзімде және тиісті сапада көрсетуге, ал Тапсырыс беруші қажетті құжаттарды ұсынуға және қызмет нәтижесін қабылдауға міндеттенеді.");
  heading("3. Шарттың құны және есеп айырысу");
  paragraph(`Шарттың жалпы құны ${contract.amount} теңгені құрайды. Төлем тәртібі: ${contract.paymentTermsKk}.`);
  heading("4. Қызмет көрсету мерзімі");
  paragraph(contract.termKk);
  heading("5. Тараптардың жауапкершілігі");
  paragraph("Тараптар осы шарт бойынша міндеттемелерін орындамағаны немесе тиісінше орындамағаны үшін Қазақстан Республикасының заңнамасына сәйкес жауап береді.");
  heading("6. Қорытынды ережелер және қол қою");
  paragraph("Шартқа Қазақстан Республикасының электрондық цифрлық қолтаңбасымен қол қойылған күннен бастап күшіне енеді. Электрондық түрде жасалған және ЭЦҚ қойылған құжат тараптар үшін заңды күшке ие.");
  paragraph(`Тапсырыс беруші: ${application.customer_name}\nЭЦҚ арқылы қол қойылады`);
  paragraph(`Орындаушы: ${application.executor_name}\nЭЦҚ арқылы қол қойылады`);

  doc.addPage();
  paragraph("ДОГОВОР ОКАЗАНИЯ УСЛУГ",{bold:true,size:16,align:"center"});
  paragraph(`${contract.city} · ${contract.contractDate}`);
  paragraph(`Договор № ${contract.number}`);
  paragraph(russianPartyInfo);
  heading("1. Предмет договора");
  paragraph(`Исполнитель оказывает услуги "${contract.subjectRu}" по объекту "${application.object_name}", а Заказчик принимает и оплачивает оказанные услуги.`);
  heading("2. Обязанности сторон");
  paragraph("Исполнитель обязуется оказать услуги в согласованный срок и с надлежащим качеством, а Заказчик — предоставить необходимые документы и принять результат услуг.");
  heading("3. Стоимость и порядок расчётов");
  paragraph(`Общая стоимость договора составляет ${contract.amount} тенге. Порядок оплаты: ${contract.paymentTermsRu}.`);
  heading("4. Срок оказания услуг");
  paragraph(contract.termRu);
  heading("5. Ответственность сторон");
  paragraph("За неисполнение или ненадлежащее исполнение обязательств по настоящему договору стороны несут ответственность в соответствии с законодательством Республики Казахстан.");
  heading("6. Заключительные положения и подписание");
  paragraph("Договор вступает в силу с даты подписания электронными цифровыми подписями сторон. Документ, оформленный в электронном виде и подписанный ЭЦП, имеет юридическую силу для сторон.");
  paragraph(`Заказчик: ${application.customer_name}\nПодписывается ЭЦП`);
  paragraph(`Исполнитель: ${application.executor_name}\nПодписывается ЭЦП`);
  doc.end();
  return complete;
}

app.post("/api/eds/challenge",(req,res)=>{
  const {login,personType,purpose,documentId}=req.body;
  if(!login || !personType) return res.status(400).json({error:"Укажите ИИН/БИН и тип участника"});
  const challenge=crypto.randomBytes(32).toString("base64");
  let payload=challenge;
  let documentChecksum=null;
  if(purpose==="document-sign" && documentId){
    const doc=db.prepare("SELECT checksum,file_path FROM documents WHERE id=?").get(documentId);
    if(!doc)return res.status(404).json({error:"Документ не найден"});
    const filePath=path.join(__dirname,"uploads",doc.file_path);
    if(!fs.existsSync(filePath))return res.status(404).json({error:"Файл документа не найден"});
    documentChecksum=crypto.createHash("sha256").update(fs.readFileSync(filePath)).digest("hex");
    if(documentChecksum!==doc.checksum)return res.status(409).json({error:"Файл документа изменён; сформируйте его заново"});
    payload=Buffer.from(`${challenge}:${documentChecksum}`).toString("base64");
  }
  edsChallenges.set(challenge,{login,personType,purpose:purpose||"login",documentId:documentId||null,documentChecksum,payload,createdAt:Date.now()});
  setTimeout(()=>edsChallenges.delete(challenge),5*60*1000);
  res.json({challenge,payload});
});
app.post("/api/eds/login",(req,res)=>{
  const {challenge,signature,login,personType}=req.body;
  const pending=challenge && edsChallenges.get(challenge);
  if(!pending || pending.purpose!=="login" || pending.login!==login || pending.personType!==personType) return res.status(400).json({error:"Срок действия запроса ЭЦП истёк"});
  try { verifyCmsEnvelope(signature); } catch(error) { return res.status(400).json({error:error.message}); }
  edsChallenges.delete(challenge);
  db.prepare("INSERT INTO eds_signatures(document_id,login,cms_signature,challenge,created_at) VALUES(?,?,?,?,?)")
    .run(null,login,signature,challenge,new Date().toISOString());
  const token=crypto.randomBytes(32).toString("hex");
  const customer=db.prepare("SELECT id,name FROM customers WHERE bin=? AND active=1").get(login);
  const executor=db.prepare("SELECT id,name FROM executors WHERE license_no=? AND active=1").get(login);
  const participant=customer?{...customer,role:"customer"}:executor?{...executor,role:"executor"}:null;
  const user=participant
    ?{id:null,name:participant.name,role:participant.role,participantId:participant.id,personType,login}
    :{id:null,name:"Арман Отарбаев",role:"administrator",personType,login};
  sessions.set(token,user);
  audit("eds_login","user",login,"Вход подтверждён реальной ЭЦП");
  res.json({token,user});
});
app.get("/api/me",requireAuth,(req,res)=>res.json({user:req.user}));

app.get("/api/dashboard",requireAuth,(req,res)=>{
  const counts={
    applications:db.prepare("SELECT COUNT(*) c FROM applications").get().c,
    customers:db.prepare("SELECT COUNT(*) c FROM customers").get().c,
    executors:db.prepare("SELECT COUNT(*) c FROM executors").get().c,
    documents:db.prepare("SELECT COUNT(*) c FROM documents").get().c
  };
  res.json({counts,audit:db.prepare("SELECT * FROM audit_log ORDER BY id DESC LIMIT 10").all()});
});
app.get("/api/applications",requireAuth,(req,res)=>{
  const q=(req.query.q||"").trim();
  let rows=db.prepare(`
    SELECT a.*, c.name customer_name, e.name executor_name
    FROM applications a JOIN customers c ON c.id=a.customer_id JOIN executors e ON e.id=a.executor_id
    ${q?"WHERE a.number LIKE ? OR a.object_name LIKE ? OR c.name LIKE ? OR e.name LIKE ?":""}
    ORDER BY a.id DESC
  `).all(...(q?[`%${q}%`,`%${q}%`,`%${q}%`,`%${q}%`]:[]));
  res.json(rows);
});
app.post("/api/applications",requireAuth,(req,res)=>{
  const {object,customerId,executorId,type}=req.body;
  if(!object||!customerId||!executorId||!type) return res.status(400).json({error:"Заполните обязательные поля"});
  const year=new Date().getFullYear();
  const seq=(db.prepare("SELECT COUNT(*) c FROM applications").get().c+1843);
  const number=`З-${year}-${seq}`;
  const now=new Date().toISOString();
  const result=db.prepare("INSERT INTO applications(number,object_name,customer_id,executor_id,expertise_type,status,created_at) VALUES(?,?,?,?,?,?,?)")
    .run(number,object,customerId,executorId,type,"review",now);
  audit("create","application",result.lastInsertRowid,number);
  res.status(201).json(db.prepare("SELECT a.*,c.name customer_name,e.name executor_name FROM applications a JOIN customers c ON c.id=a.customer_id JOIN executors e ON e.id=a.executor_id WHERE a.id=?").get(result.lastInsertRowid));
});
app.patch("/api/applications/:id/status",requireAuth,(req,res)=>{
  const allowed=["review","contract","work","act","done"];
  if(!allowed.includes(req.body.status)) return res.status(400).json({error:"Недопустимый статус"});
  db.prepare("UPDATE applications SET status=? WHERE id=?").run(req.body.status,req.params.id);
  audit("status_change","application",req.params.id,req.body.status);
  res.json({ok:true});
});
app.get("/api/customers",requireAuth,(req,res)=>res.json(db.prepare("SELECT * FROM customers ORDER BY id").all()));
app.get("/api/executors",requireAuth,(req,res)=>res.json(db.prepare("SELECT * FROM executors ORDER BY id").all()));
app.post("/api/customers",requireAuth,(req,res)=>{
  if(!req.body.name||!req.body.bin) return res.status(400).json({error:"Укажите название и БИН"});
  const r=db.prepare("INSERT INTO customers(name,bin) VALUES(?,?)").run(req.body.name,req.body.bin);audit("create","customer",r.lastInsertRowid,req.body.name);res.status(201).json({id:r.lastInsertRowid,...req.body});
});
app.post("/api/executors",requireAuth,(req,res)=>{
  if(!req.body.name||!req.body.license) return res.status(400).json({error:"Укажите название и номер лицензии"});
  const r=db.prepare("INSERT INTO executors(name,license_no) VALUES(?,?)").run(req.body.name,req.body.license);audit("create","executor",r.lastInsertRowid,req.body.name);res.status(201).json({id:r.lastInsertRowid,name:req.body.name,license_no:req.body.license});
});
app.get("/api/documents",requireAuth,(req,res)=>res.json(db.prepare("SELECT d.*,a.number application_number FROM documents d LEFT JOIN applications a ON a.id=d.application_id ORDER BY d.id DESC").all()));
app.post("/api/contracts",requireAuth,async(req,res)=>{
  const {applicationId,city,contractDate,amount,subjectKk,subjectRu,paymentTermsKk,paymentTermsRu,termKk,termRu}=req.body;
  const parsedContractDate=new Date(`${contractDate}T00:00:00.000Z`);
  if(!applicationId||!city||!contractDate||!subjectKk||!subjectRu||!paymentTermsKk||!paymentTermsRu||!termKk||!termRu||!Number.isFinite(Number(amount))||Number(amount)<=0||
    !/^\d{4}-\d{2}-\d{2}$/.test(String(contractDate))||Number.isNaN(parsedContractDate.getTime())||parsedContractDate.toISOString().slice(0,10)!==contractDate){
    return res.status(400).json({error:"Заполните все поля договора и укажите сумму больше нуля"});
  }
  const application=db.prepare(`
    SELECT a.*,c.name customer_name,c.bin customer_bin,e.name executor_name,e.license_no executor_license
    FROM applications a JOIN customers c ON c.id=a.customer_id JOIN executors e ON e.id=a.executor_id
    WHERE a.id=?
  `).get(applicationId);
  if(!application)return res.status(404).json({error:"Заявка не найдена"});
  if(!mayAccessApplication(req.user,application))return res.status(403).json({error:"Нет доступа к этой заявке"});
  const contractNumber=`Д-${new Date().getFullYear()}-${crypto.randomUUID().slice(0,8).toUpperCase()}`;
  const contract={number:contractNumber,city:String(city).trim(),contractDate:String(contractDate),amount:String(amount),subjectKk:String(subjectKk).trim(),subjectRu:String(subjectRu).trim(),paymentTermsKk:String(paymentTermsKk).trim(),paymentTermsRu:String(paymentTermsRu).trim(),termKk:String(termKk).trim(),termRu:String(termRu).trim()};
  if(Object.values(contract).some(value=>!value)||Object.values(contract).some(value=>value.length>2000)){
    return res.status(400).json({error:"Проверьте заполнение полей договора (максимум 2000 символов на поле)"});
  }
  try{
    const pdf=await buildContractPdf(contract,application);
    const storedName=`${crypto.randomUUID()}.pdf`;
    const originalName=`${contractNumber}_${application.number}.pdf`;
    fs.writeFileSync(path.join(__dirname,"uploads",storedName),pdf);
    const checksum=crypto.createHash("sha256").update(pdf).digest("hex");
    const result=db.prepare("INSERT INTO documents(application_id,type,name,original_name,file_path,checksum,status,created_at) VALUES(?,?,?,?,?,?,?,?)")
      .run(application.id,"Договор",originalName,originalName,storedName,checksum,"draft",new Date().toISOString());
    audit("create","document",result.lastInsertRowid,`Сформирован двуязычный договор ${contractNumber}`);
    res.status(201).json({id:result.lastInsertRowid,name:originalName,checksum});
  }catch(error){
    console.error("Не удалось сформировать договор:",error);
    res.status(500).json({error:`Не удалось сформировать PDF-договор: ${error.message}`});
  }
});
app.post("/api/documents",requireAuth,upload.array("files",20),(req,res)=>{
  const applicationId=req.body.applicationId||null;
  const type=req.body.type||"Прочий документ";
  const inserted=[];
  for(const file of req.files||[]){
    const content=fs.readFileSync(file.path);
    const checksum=crypto.createHash("sha256").update(content).digest("hex");
    const r=db.prepare("INSERT INTO documents(application_id,type,name,original_name,file_path,checksum,status,created_at) VALUES(?,?,?,?,?,?,?,?)")
      .run(applicationId,type,file.originalname,file.originalname,file.filename,checksum,"draft",new Date().toISOString());
    audit("upload","document",r.lastInsertRowid,file.originalname);inserted.push({id:r.lastInsertRowid,name:file.originalname,checksum});
  }
  res.status(201).json(inserted);
});
app.get("/api/documents/:id/download",requireAuth,(req,res)=>{
  const doc=db.prepare("SELECT * FROM documents WHERE id=?").get(req.params.id);
  if(!doc) return res.status(404).json({error:"Документ не найден"});
  res.download(path.join(__dirname,"uploads",doc.file_path),doc.original_name);
});
app.post("/api/documents/:id/sign",requireAuth,(req,res)=>{
  const doc=db.prepare("SELECT * FROM documents WHERE id=?").get(req.params.id);
  if(!doc) return res.status(404).json({error:"Документ не найден"});
  const {cmsSignature,challenge}=req.body;
  if(!challenge || !cmsSignature) return res.status(400).json({error:"Подпись ЭЦП обязательна"});
  try { verifyCmsEnvelope(cmsSignature); } catch(error) { return res.status(400).json({error:error.message}); }
  const pending=edsChallenges.get(challenge);
  if(!pending || pending.purpose!=="document-sign" || String(pending.documentId)!==String(doc.id)) {
    return res.status(400).json({error:"Запрос подписи недействителен"});
  }
  if(pending.login!==req.user.login || pending.personType!==req.user.personType) {
    return res.status(403).json({error:"Подписывать документ может только участник, создавший запрос ЭЦП"});
  }
  const filePath=path.join(__dirname,"uploads",doc.file_path);
  if(!fs.existsSync(filePath)||crypto.createHash("sha256").update(fs.readFileSync(filePath)).digest("hex")!==pending.documentChecksum){
    edsChallenges.delete(challenge);
    return res.status(409).json({error:"Файл документа изменился после создания запроса ЭЦП"});
  }
  edsChallenges.delete(challenge);
  db.prepare("INSERT INTO eds_signatures(document_id,login,cms_signature,challenge,created_at) VALUES(?,?,?,?,?)")
    .run(doc.id,pending.login,cmsSignature,challenge,new Date().toISOString());
  db.prepare("UPDATE documents SET status=? WHERE id=?").run("signed:"+cmsSignature.slice(0,200),doc.id);
  audit("sign","document",doc.id,"Документ подписан реальной ЭЦП");
  res.json({ok:true,status:"Подписан ЭЦП"});
});
app.get("/api/search",requireAuth,(req,res)=>{
  const q=(req.query.q||"").trim();
  if(!q) return res.json([]);
  const like=`%${q}%`;
  const applications=db.prepare("SELECT number id,object_name name,'Заявка' type FROM applications WHERE number LIKE ? OR object_name LIKE ?").all(like,like);
  const customers=db.prepare("SELECT bin id,name,'Заказчик' type FROM customers WHERE name LIKE ? OR bin LIKE ?").all(like,like);
  const executors=db.prepare("SELECT license_no id,name,'Исполнитель' type FROM executors WHERE name LIKE ? OR license_no LIKE ?").all(like,like);
  res.json([...applications,...customers,...executors].slice(0,20));
});
app.get("/api/chat/applications",requireAuth,(req,res)=>{
  if(req.user.role==="support")return res.json([]);
  const rows=db.prepare(`
    SELECT a.id,a.number,a.object_name,a.customer_id,a.executor_id,c.name customer_name,e.name executor_name
    FROM applications a JOIN customers c ON c.id=a.customer_id JOIN executors e ON e.id=a.executor_id
    ORDER BY a.id DESC
  `).all().filter(application=>mayAccessApplication(req.user,application));
  res.json(rows);
});
app.get("/api/chat/applications/:id/messages",requireAuth,(req,res)=>{
  const application=db.prepare("SELECT * FROM applications WHERE id=?").get(req.params.id);
  if(!mayAccessApplication(req.user,application))return res.status(application?403:404).json({error:application?"Нет доступа к переписке":"Заявка не найдена"});
  res.json(chatMessageView(chatMessageRows("application",application.id)));
});
app.post("/api/chat/applications/:id/messages",requireAuth,chatUpload.array("files",10),(req,res)=>{
  const files=req.files||[];
  try{
    const application=db.prepare("SELECT * FROM applications WHERE id=?").get(req.params.id);
    if(!mayAccessApplication(req.user,application)){cleanChatUploads(files);return res.status(application?403:404).json({error:application?"Нет доступа к переписке":"Заявка не найдена"});}
    const id=saveChatMessage("application",application.id,req.user,req.body.body,files);
    audit("chat_message","application",application.id,`Сообщение от ${req.user.name}`);
    res.status(201).json({id});
  }catch(error){cleanChatUploads(files);res.status(400).json({error:error.message});}
});
app.get("/api/support/chat/messages",requireAuth,(req,res)=>{
  const ticket=getSupportBotTicket(req.user);
  res.json(chatMessageView(chatMessageRows("support",ticket.id)));
});
app.post("/api/support/chat/messages",requireAuth,chatUpload.array("files",10),(req,res)=>{
  const files=req.files||[];
  try{
    const body=String(req.body.body||"").trim();
    if(!body&&files.length===0){cleanChatUploads(files);return res.status(400).json({error:"Напишите сообщение или прикрепите файл"});}
    const ticket=getSupportBotTicket(req.user);
    const messageId=saveChatMessage("support",ticket.id,req.user,body,files);
    const botReply=supportBotReply(body,files.length>0);
    saveChatMessage("support",ticket.id,{name:"Бот техподдержки",role:"support",login:"built-in"},botReply,[]);
    db.prepare("UPDATE support_tickets SET updated_at=? WHERE id=?").run(new Date().toISOString(),ticket.id);
    audit("support_bot_message","support_ticket",ticket.id,`Сообщение от ${req.user.name}`);
    res.status(201).json({id:messageId});
  }catch(error){cleanChatUploads(files);res.status(400).json({error:error.message});}
});
app.get("/api/support/tickets",requireAuth,(req,res)=>{
  const rows=req.user.role==="support"
    ?db.prepare("SELECT * FROM support_tickets ORDER BY CASE status WHEN 'open' THEN 0 ELSE 1 END,updated_at DESC").all()
    :db.prepare("SELECT * FROM support_tickets WHERE requester_key=? ORDER BY updated_at DESC").all(userKey(req.user));
  res.json(rows);
});
app.post("/api/support/tickets",requireAuth,chatUpload.array("files",10),(req,res)=>{
  const files=req.files||[];
  try{
    if(req.user.role==="support"){cleanChatUploads(files);return res.status(403).json({error:"Сотрудник поддержки не может создавать обращения"});}
    const subject=String(req.body.subject||"").trim();
    if(!subject){cleanChatUploads(files);return res.status(400).json({error:"Укажите тему обращения"});}
    if(!String(req.body.body||"").trim()&&files.length===0){cleanChatUploads(files);return res.status(400).json({error:"Добавьте описание или файл"});}
    const now=new Date().toISOString();
    const result=db.prepare("INSERT INTO support_tickets(requester_key,requester_name,subject,status,created_at,updated_at) VALUES(?,?,?,'open',?,?)")
      .run(userKey(req.user),req.user.name,subject,now,now);
    saveChatMessage("support",result.lastInsertRowid,req.user,req.body.body,files);
    audit("support_ticket","support_ticket",result.lastInsertRowid,subject);
    res.status(201).json({id:result.lastInsertRowid});
  }catch(error){cleanChatUploads(files);res.status(400).json({error:error.message});}
});
app.get("/api/support/tickets/:id/messages",requireAuth,(req,res)=>{
  const ticket=db.prepare("SELECT * FROM support_tickets WHERE id=?").get(req.params.id);
  if(!ticket||!mayAccessTicket(req.user,ticket))return res.status(ticket?403:404).json({error:ticket?"Нет доступа к обращению":"Обращение не найдено"});
  res.json(chatMessageView(chatMessageRows("support",ticket.id)));
});
app.post("/api/support/tickets/:id/messages",requireAuth,chatUpload.array("files",10),(req,res)=>{
  const files=req.files||[];
  try{
    const ticket=db.prepare("SELECT * FROM support_tickets WHERE id=?").get(req.params.id);
    if(!ticket||!mayAccessTicket(req.user,ticket)){cleanChatUploads(files);return res.status(ticket?403:404).json({error:ticket?"Нет доступа к обращению":"Обращение не найдено"});}
    const id=saveChatMessage("support",ticket.id,req.user,req.body.body,files);
    db.prepare("UPDATE support_tickets SET updated_at=?,status=CASE WHEN ?='support' THEN 'open' ELSE status END WHERE id=?")
      .run(new Date().toISOString(),req.user.role,ticket.id);
    audit("support_reply","support_ticket",ticket.id,`Ответ от ${req.user.name}`);
    res.status(201).json({id});
  }catch(error){cleanChatUploads(files);res.status(400).json({error:error.message});}
});
app.patch("/api/support/tickets/:id/status",requireAuth,(req,res)=>{
  if(req.user.role!=="support")return res.status(403).json({error:"Действие доступно только сотруднику техподдержки"});
  if(!["open","closed"].includes(req.body.status))return res.status(400).json({error:"Недопустимый статус обращения"});
  const result=db.prepare("UPDATE support_tickets SET status=?,updated_at=? WHERE id=?").run(req.body.status,new Date().toISOString(),req.params.id);
  if(!result.changes)return res.status(404).json({error:"Обращение не найдено"});
  res.json({ok:true});
});
app.get("/api/chat/attachments/:id/download",requireAuth,(req,res)=>{
  const attachment=db.prepare(`
    SELECT a.*,m.channel_type,m.channel_id FROM chat_attachments a
    JOIN chat_messages m ON m.id=a.message_id WHERE a.id=?
  `).get(req.params.id);
  if(!attachment)return res.status(404).json({error:"Файл не найден"});
  const allowed=attachment.channel_type==="application"
    ?mayAccessApplication(req.user,db.prepare("SELECT * FROM applications WHERE id=?").get(attachment.channel_id))
    :mayAccessTicket(req.user,db.prepare("SELECT * FROM support_tickets WHERE id=?").get(attachment.channel_id));
  if(!allowed)return res.status(403).json({error:"Нет доступа к файлу"});
  res.download(path.join(chatFilesDir,attachment.file_name),attachment.original_name);
});

app.listen(port,()=>console.log(`НЦИС-КВЭ работает: http://127.0.0.1:${port}`));
