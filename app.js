let token = sessionStorage.getItem("ncis_token");
let currentUser = null;
const content = document.getElementById("content");

async function api(path, options={}) {
  const headers = { ...(options.headers||{}) };
  if (token) headers.Authorization = `Bearer ${token}`;
  if (!(options.body instanceof FormData)) headers["Content-Type"] = "application/json";
  const response = await fetch(path, { ...options, headers });
  const data = await response.json().catch(()=>({}));
  if (!response.ok) throw new Error(data.error || "Ошибка сервера");
  return data;
}
function showToast(title,text) {
  const el=document.getElementById("toast");
  document.getElementById("toastTitle").textContent=title;
  document.getElementById("toastText").textContent=text;
  el.classList.add("show");
  clearTimeout(window.toastTimer);
  window.toastTimer=setTimeout(()=>el.classList.remove("show"),3200);
}
function escapeHtml(value) {
  return String(value??"").replace(/[&<>"']/g,char=>({"&":"&amp;","<":"&lt;",">":"&gt;",'"':"&quot;","'":"&#39;"}[char]));
}
function statusInfo(status) {
  return {
    review:["review","На проверке"], contract:["contract","Договор"],
    work:["work","В работе"], act:["act","АВР"], done:["done","Завершена"]
  }[status] || ["review","Новая"];
}
function dateRu(value) {
  if (!value) return "";
  return new Intl.DateTimeFormat("ru-RU").format(new Date(value));
}
async function createEdSChallenge(login,personType) {
  return api("/api/eds/challenge",{method:"POST",body:JSON.stringify({login,personType,purpose:"login"})});
}
async function signWithRealEDS(data) {
  if(!window.NCALayerClient) throw new Error("Клиент ЭЦП NCALayer не найден");
  let client;
  try {
    client=new NCALayerClient("wss://127.0.0.1:13579",true);
    await client.connect(true);
  } catch(error) {
    const detail=error?.message ? `: ${error.message}` : "";
    throw new Error(`NCALayer недоступен. Запустите NCALayer и разрешите доступ сайту${detail}`);
  }
  try{
    const cms=await client.basicsSignCMS(
      NCALayerClient.basicsStorageAll,
      data,
      NCALayerClient.basicsCMSParamsDetached,
      NCALayerClient.basicsSignerSignAny
    );
    if(!cms || typeof cms!=="string" || cms.length<100) throw new Error("Подпись ЭЦП не получена");
    return cms;
  }catch(error){if(error.canceledByUser)throw new Error("Подписание отменено пользователем");throw new Error(error.toString())}
}
function blobToBase64(blob){
  return new Promise((resolve,reject)=>{
    const reader=new FileReader();
    reader.onload=()=>resolve(reader.result.split(",")[1]);
    reader.onerror=()=>reject(new Error("Не удалось прочитать документ"));
    reader.readAsDataURL(blob);
  });
}
function stat(label,value,trend,cls=""){return `<div class="stat-card"><div class="stat-label">${label}</div><div class="stat-row"><div class="stat-value">${value}</div><div class="stat-trend ${cls}">${trend}</div></div></div>`;}

async function dashboard() {
  const data=await api("/api/dashboard");
  const applications=await api("/api/applications");
  const audit=data.audit || [];
  const rows=applications.slice(0,5).map(a=>{
    const s=statusInfo(a.status);
    return `<tr><td><span class="app-id">${a.number}</span></td><td><strong>${a.object_name}</strong></td><td>${a.customer_name}</td><td><span class="status ${s[0]}">${s[1]}</span></td><td>${dateRu(a.created_at)}</td></tr>`;
  }).join("");
  return `<div class="page-enter">
    <div class="page-title"><div><div class="eyebrow">РАБОЧИЙ КАБИНЕТ</div><h1>Добрый день, ${currentUser?.name||"пользователь"}</h1></div><div class="date">${dateRu(new Date())}</div></div>
    <div class="stats-grid">
      ${stat("Всего заявок",data.counts.applications,"актуально")}
      ${stat("Исполнители",data.counts.executors,"активная база","")}
      ${stat("Заказчики",data.counts.customers,"активная база","")}
      ${stat("Документы",data.counts.documents,"в реестре","warn")}
    </div>
    <div class="dashboard-grid">
      <div class="panel"><div class="panel-head"><h3>Последние заявки</h3><button class="text-btn" data-view="applications">Все заявки →</button></div>
        <table class="table"><thead><tr><th>Номер</th><th>Объект</th><th>Заказчик</th><th>Статус</th><th>Дата</th></tr></thead><tbody>${rows}</tbody></table>
      </div>
      <div class="panel"><div class="panel-head"><h3>Журнал действий</h3></div>
        <div class="workflow">${audit.slice(0,5).map((x,i)=>`<div class="work-row"><div class="work-num">${i+1}</div><div class="work-text"><strong>${x.action}</strong><span>${x.details||x.entity}</span></div><div class="work-time">${dateRu(x.created_at)}</div></div>`).join("")}</div>
      </div>
    </div>
  </div>`;
}

async function applicationsPage() {
  const rows=await api("/api/applications");
  return `<div class="page-enter"><div class="page-title"><div><div class="eyebrow">РЕЕСТР</div><h1>Заявки</h1></div></div>
  <div class="toolbar"><button class="filter-btn active" data-filter="">Все</button><button class="filter-btn" data-filter="review">На проверке</button><button class="filter-btn" data-filter="contract">Договор</button><button class="filter-btn" data-filter="work">В работе</button><button class="filter-btn" data-filter="act">АВР</button><button class="filter-btn" data-filter="done">Завершены</button></div>
  <div class="panel"><table class="table"><thead><tr><th>Индивидуальный номер</th><th>Объект</th><th>Заказчик</th><th>Статус</th><th>Действие</th></tr></thead><tbody id="applicationsBody">${applicationsRows(rows)}</tbody></table></div></div>`;
}
function applicationsRows(rows) {
  return rows.map(a=>{
    const s=statusInfo(a.status);
    return `<tr data-status="${a.status}"><td><span class="app-id">${a.number}</span></td><td><strong>${a.object_name}</strong></td><td>${a.customer_name}</td><td><span class="status ${s[0]}">${s[1]}</span></td><td><select class="status-select" data-id="${a.id}"><option value="">Изменить статус</option><option value="review">На проверке</option><option value="contract">Договор</option><option value="work">В работе</option><option value="act">АВР</option><option value="done">Завершена</option></select></td></tr>`;
  }).join("") || `<tr><td colspan="5">Заявок не найдено</td></tr>`;
}

async function entityPage(title,type) {
  const isCustomer=type==="customer";
  const items=await api(isCustomer?"/api/customers":"/api/executors");
  return `<div class="page-enter"><div class="page-title"><div><div class="eyebrow">БАЗА ДАННЫХ</div><h1>${title}</h1></div><button class="primary-btn" id="addEntityBtn">＋ Добавить</button></div>
  <div class="toolbar"><button class="filter-btn active">Все организации</button><button class="filter-btn">Активные</button></div>
  <div class="card-grid">${items.map((i,n)=>`<div class="entity-card"><div class="entity-head"><div class="entity-logo">${isCustomer?(i.name.match(/[A-ZА-Я]/g)||["О"])[0]:String(n+1).padStart(2,"0")}</div><div><strong>${i.name}</strong><span>${isCustomer?`БИН ${i.bin}`:i.license_no}</span></div></div><div class="entity-meta"><div><span>Статус</span><strong>${i.active?"Активна":"Неактивна"}</strong></div></div></div>`).join("")}</div></div>`;
}

function expertiseSubjectKk(value){
  return {
    "Комплексная вневедомственная экспертиза":"Кешенді ведомстводан тыс сараптама",
    "Экспертиза проектной документации":"Жобалау құжаттамасының сараптамасы",
    "Экспертиза сметной документации":"Сметалық құжаттаманың сараптамасы"
  }[value]||"Сараптама қызметтері";
}
async function documentsPage() {
  const [docs,applications]=await Promise.all([api("/api/documents"),api("/api/applications")]);
  return `<div class="page-enter"><div class="page-title"><div><div class="eyebrow">ДОКУМЕНТООБОРОТ</div><h1>Документы</h1></div><div class="document-actions"><button class="primary-btn" id="createContractBtn">＋ Создать договор</button><button class="secondary-btn" id="uploadDocumentBtn">Добавить документ</button></div></div>
  <form class="panel contract-form" id="contractForm" hidden>
    <div class="panel-head"><h3>Формирование двуязычного договора</h3><span>Сначала казахский, затем русский</span></div>
    <div class="form-grid">
      <label>Заявка<select name="applicationId" required>${applications.map(application=>`<option value="${application.id}">${escapeHtml(application.number)} · ${escapeHtml(application.object_name)}</option>`).join("")}</select></label>
      <label>Город<input name="city" required value="Астана" maxlength="120" /></label>
      <label>Дата договора<input name="contractDate" type="date" required value="${new Date().toISOString().slice(0,10)}" /></label>
      <label>Стоимость, ₸<input name="amount" type="number" min="0.01" step="0.01" required placeholder="Например, 250000" /></label>
      <label>Предмет услуг · қазақша<input name="subjectKk" required value="${escapeHtml(expertiseSubjectKk(applications[0]?.expertise_type))}" maxlength="500" /></label>
      <label>Предмет услуг · русский<input name="subjectRu" required value="${escapeHtml(applications[0]?.expertise_type||"Экспертиза проектной документации")}" maxlength="500" /></label>
      <label>Порядок оплаты · қазақша<input name="paymentTermsKk" required value="көрсетілген қызметтер актісіне қол қойылған күннен бастап 10 жұмыс күні ішінде төлеу" maxlength="1000" /></label>
      <label>Порядок оплаты · русский<input name="paymentTermsRu" required value="оплата в течение 10 рабочих дней с даты подписания акта оказанных услуг" maxlength="1000" /></label>
      <label>Срок оказания услуг · қазақша<input name="termKk" required value="Қызмет көрсету мерзімі құжаттардың толық топтамасы ұсынылған күннен бастап тараптармен келісіледі." maxlength="1000" /></label>
      <label>Срок оказания услуг · русский<input name="termRu" required value="Срок оказания услуг согласовывается сторонами с даты предоставления полного комплекта документов." maxlength="1000" /></label>
    </div>
    <div class="modal-actions"><button type="button" class="secondary-btn" id="cancelContractBtn">Отмена</button><button type="submit" class="primary-btn">Сформировать PDF</button></div>
  </form>
  <div class="document-list">${docs.map(d=>`<div class="doc-row"><div class="doc-icon">${escapeHtml(d.type[0]||"Д")}</div><div class="doc-name"><strong>${escapeHtml(d.original_name)}</strong><span>${escapeHtml(d.type)} · ${escapeHtml(d.application_number||"Общее")}</span></div><div class="doc-meta">${dateRu(d.created_at)}</div><div class="doc-status">${d.status.startsWith("signed")?"Подписан ЭЦП":"Черновик"}</div><button class="text-btn doc-download" data-id="${d.id}">Скачать</button><button class="text-btn doc-sign" data-id="${d.id}">Подписать ЭЦП</button></div>`).join("")||'<div class="doc-row">Документы пока не загружены</div>'}</div></div>`;
}

async function chatsPage() {
  const applications=await api("/api/chat/applications");
  return `<div class="page-enter">
    <div class="page-title"><div><div class="eyebrow">ОБСУЖДЕНИЯ</div><h1>Чаты по заявкам</h1></div></div>
    ${applications.length?`<div class="panel chat-panel">
      <div class="chat-toolbar"><label>Заявка<select id="chatApplicationSelect">${applications.map(a=>`<option value="${a.id}">${escapeHtml(a.number)} · ${escapeHtml(a.object_name)} (${escapeHtml(a.customer_name)} / ${escapeHtml(a.executor_name)})</option>`).join("")}</select></label><span>Заказчик ↔ исполнитель</span></div>
      <div class="chat-messages" id="applicationChatMessages" aria-live="polite"></div>
      <form class="chat-compose" id="applicationChatForm"><textarea name="body" placeholder="Напишите сообщение..." rows="2"></textarea><div class="chat-compose-actions"><label class="file-pick">＋ Фото, видео, GIF или файл<input type="file" name="files" multiple accept="image/*,video/*,.gif,*/*"></label><button class="primary-btn">Отправить</button></div><div class="selected-files" id="applicationChatSelectedFiles">Можно прикрепить несколько файлов, до 100 МБ каждый.</div></form>
    </div>`:'<div class="panel chat-empty">Нет заявок для переписки.</div>'}
  </div>`;
}

async function supportPage() {
  return `<div class="page-enter">
    <div class="page-title"><div><div class="eyebrow">ПОМОЩЬ</div><h1>Техническая поддержка</h1></div></div>
    <div class="panel chat-panel">
      <div class="chat-toolbar"><strong>Бот техподдержки</strong><span>Помощь по входу, ЭЦП, загрузке файлов и чатам</span></div>
      <div class="chat-messages" id="supportBotMessages" aria-live="polite"></div>
      <div class="support-prompts"><span>Частые вопросы:</span><button class="filter-btn support-prompt" data-prompt="Не получается войти по ЭЦП">Вход и ЭЦП</button><button class="filter-btn support-prompt" data-prompt="Не загружается файл">Загрузка файла</button><button class="filter-btn support-prompt" data-prompt="Проблема в чате по заявке">Чаты</button></div>
      <form class="chat-compose" id="supportBotForm"><textarea name="body" placeholder="Опишите проблему..." rows="2"></textarea><div class="chat-compose-actions"><label class="file-pick">＋ Фото, видео, GIF или файл<input type="file" name="files" multiple accept="image/*,video/*,.gif,*/*"></label><button class="primary-btn">Отправить</button></div><div class="selected-files" id="supportBotSelectedFiles">Можно прикрепить несколько файлов, до 100 МБ каждый.</div></form>
    </div>
  </div>`;
}

function renderMessages(container,messages) {
  container.innerHTML=messages.map(message=>`<article class="chat-message${message.sender_name==="Бот техподдержки"?" bot-message":""}"><div class="message-meta"><strong>${escapeHtml(message.sender_name)}</strong><span>${dateRu(message.created_at)} · ${new Intl.DateTimeFormat("ru-RU",{hour:"2-digit",minute:"2-digit"}).format(new Date(message.created_at))}</span></div>${message.body?`<p>${escapeHtml(message.body)}</p>`:""}${message.attachments.map(file=>`<button class="attachment-link" data-attachment-id="${file.id}">📎 ${escapeHtml(file.name)} <small>(${Math.ceil(file.size/1024)} КБ)</small></button>`).join("")}</article>`).join("")||'<div class="chat-empty">Сообщений пока нет.</div>';
  container.scrollTop=container.scrollHeight;
  container.querySelectorAll("[data-attachment-id]").forEach(button=>button.addEventListener("click",()=>downloadChatAttachment(button.dataset.attachmentId)));
}
function fileSizeLabel(size) {
  return size<1024*1024?`${Math.max(1,Math.round(size/1024))} КБ`:`${(size/1024/1024).toFixed(1)} МБ`;
}
function showSelectedFiles(input,status) {
  const files=[...input.files];
  status.innerHTML=files.length
    ?`Прикреплено файлов: ${files.length}<br>${files.map(file=>`${escapeHtml(file.name)} <small>(${fileSizeLabel(file.size)})</small>`).join("<br>")}`
    :"Можно прикрепить несколько файлов, до 100 МБ каждый.";
}
function chatFilesWithinLimit(form) {
  const oversized=[...form.querySelector('input[type="file"]').files].find(file=>file.size>100*1024*1024);
  if(!oversized)return true;
  showToast("Файл слишком большой",`${oversized.name}: максимальный размер — 100 МБ`);
  return false;
}
async function downloadChatAttachment(id) {
  try{
    const response=await fetch(`/api/chat/attachments/${id}/download`,{headers:{Authorization:`Bearer ${token}`}});
    if(!response.ok)throw new Error("Не удалось скачать вложение");
    const blob=await response.blob(),url=URL.createObjectURL(blob),link=document.createElement("a");
    link.href=url;link.download=response.headers.get("Content-Disposition")?.match(/filename="([^"]+)"/)?.[1]||"attachment";link.click();URL.revokeObjectURL(url);
  }catch(error){showToast("Ошибка",error.message)}
}
async function loadApplicationMessages(applicationId) {
  const container=document.getElementById("applicationChatMessages");
  if(!container)return;
  renderMessages(container,await api(`/api/chat/applications/${applicationId}/messages`));
}
async function loadSupportBotMessages() {
  const container=document.getElementById("supportBotMessages");
  if(!container)return;
  renderMessages(container,await api("/api/support/chat/messages"));
}

async function analyticsPage() {
  const apps=await api("/api/applications");
  const counts={review:0,contract:0,work:0,act:0,done:0};
  apps.forEach(a=>counts[a.status]=(counts[a.status]||0)+1);
  const bars=[58,72,46,84,68,92,76];
  return `<div class="page-enter"><div class="page-title"><div><div class="eyebrow">ОТЧЁТНОСТЬ</div><h1>Аналитика</h1></div></div>
  <div class="analytics-grid"><div class="panel chart-panel"><div class="panel-head" style="padding:0"><h3>Динамика заявок</h3></div><div class="chart">${bars.map((h,i)=>`<div class="bar-col"><div class="bar" style="height:${h}%"></div><span>${["Июн","Июл","Авг","Сен","Окт","Ноя","Дек"][i]}</span></div>`).join("")}</div></div>
  <div class="panel"><div class="panel-head"><h3>Статусы заявок</h3></div><div class="progress-list">${Object.entries(counts).map(([k,v])=>`<div class="progress-item"><div><span>${statusInfo(k)[1]}</span><strong>${v}</strong></div><div class="progress-track"><i style="width:${Math.max(v*20,8)}%"></i></div></div>`).join("")}</div></div></div></div>`;
}

async function render(view) {
  clearInterval(window.chatRefreshTimer);
  document.querySelectorAll(".nav-item").forEach(n=>n.classList.toggle("active",n.dataset.view===view));
  const pages={
    dashboard,applications:applicationsPage,customers:()=>entityPage("Заказчики","customer"),
    executors:()=>entityPage("Исполнители","executor"),documents:documentsPage,
    chats:chatsPage,support:supportPage,analytics:analyticsPage,
    settings:()=>Promise.resolve('<div class="page-enter"><div class="page-title"><div><div class="eyebrow">СИСТЕМА</div><h1>Настройки</h1></div></div><div class="panel" style="padding:18px"><p>ЭЦП и интеграционные параметры требуют настройки утверждённого казахстанского провайдера подписи.</p></div></div>')
  };
  content.innerHTML='<div class="page-enter" style="padding:30px">Загрузка…</div>';
  try { content.innerHTML=await (pages[view]||dashboard)(); bindRendered(view); }
  catch(error){ if(error.message.includes("авторизация")) openLogin(); else showToast("Ошибка",error.message); }
}
function bindRendered(view){
  content.querySelectorAll("[data-view]").forEach(b=>b.addEventListener("click",()=>render(b.dataset.view)));
  content.querySelectorAll("[data-filter]").forEach(b=>b.addEventListener("click",()=>{
    content.querySelectorAll("[data-filter]").forEach(x=>x.classList.remove("active"));b.classList.add("active");
    const filter=b.dataset.filter;
    content.querySelectorAll("#applicationsBody tr").forEach(row=>row.style.display=!filter||row.dataset.status===filter?"":"none");
  }));
  content.querySelectorAll(".status-select").forEach(select=>select.addEventListener("change",async()=>{
    if(!select.value)return;
    try{await api(`/api/applications/${select.dataset.id}/status`,{method:"PATCH",body:JSON.stringify({status:select.value})});showToast("Статус изменён","Процесс заявки обновлён");render("applications")}catch(e){showToast("Ошибка",e.message)}
  }));
  content.querySelectorAll(".doc-download").forEach(b=>b.addEventListener("click",async()=>{
    try {
      const response=await fetch(`/api/documents/${b.dataset.id}/download`,{headers:{Authorization:`Bearer ${token}`}});
      if(!response.ok)throw new Error("Не удалось скачать документ");
      const blob=await response.blob();
      const url=URL.createObjectURL(blob);
      const link=document.createElement("a");
      link.href=url;
      link.download=response.headers.get("Content-Disposition")?.match(/filename="([^"]+)"/)?.[1]||"document";
      link.click();
      URL.revokeObjectURL(url);
    } catch(error){showToast("Ошибка",error.message)}
  }));
  content.querySelectorAll(".doc-sign").forEach(b=>b.addEventListener("click",async()=>{
    try{
      if(!currentUser?.login||!currentUser?.personType)throw new Error("Не удалось определить участника текущей сессии");
      const challengeResponse=await api("/api/eds/challenge",{method:"POST",body:JSON.stringify({login:currentUser.login,personType:currentUser.personType,purpose:"document-sign",documentId:b.dataset.id})});
      const cmsSignature=await signWithRealEDS(challengeResponse.payload);
      await api(`/api/documents/${b.dataset.id}/sign`,{method:"POST",body:JSON.stringify({challenge:challengeResponse.challenge,cmsSignature})});
      showToast("Документ подписан","Настоящая ЭЦП сохранена в реестре");render("documents");
    }catch(e){showToast("Подписание не выполнено",e.message)}
  }));
  const createContractButton=content.querySelector("#createContractBtn");
  const contractForm=content.querySelector("#contractForm");
  if(createContractButton&&contractForm){
    createContractButton.addEventListener("click",()=>{
      if(!contractForm.querySelector('[name="applicationId"]').options.length){
        showToast("Нет заявок","Сначала создайте заявку, чтобы сформировать договор");
        return;
      }
      contractForm.hidden=false;
      contractForm.scrollIntoView({behavior:"smooth",block:"start"});
    });
    content.querySelector("#cancelContractBtn").addEventListener("click",()=>{contractForm.hidden=true});
    contractForm.querySelector('[name="applicationId"]').addEventListener("change",async event=>{
      try{
        const applications=await api("/api/applications");
        const application=applications.find(item=>String(item.id)===event.target.value);
        if(application){
          contractForm.querySelector('[name="subjectKk"]').value=expertiseSubjectKk(application.expertise_type);
          contractForm.querySelector('[name="subjectRu"]').value=application.expertise_type;
        }
      }catch(error){showToast("Не удалось загрузить заявку",error.message)}
    });
    contractForm.addEventListener("submit",async event=>{
      event.preventDefault();
      const values=Object.fromEntries(new FormData(contractForm).entries());
      try{
        await api("/api/contracts",{method:"POST",body:JSON.stringify(values)});
        showToast("Договор сформирован","PDF на казахском и русском языках добавлен в документы");
        render("documents");
      }catch(error){showToast("Не удалось сформировать договор",error.message)}
    });
  }
  const add=content.querySelector("#addEntityBtn");
  if(add)add.addEventListener("click",()=>openEntityModal(view));
  const upload=content.querySelector("#uploadDocumentBtn");
  if(upload)upload.addEventListener("click",()=>openDocumentModal());
  const applicationSelect=content.querySelector("#chatApplicationSelect");
  if(applicationSelect){
    const refresh=()=>loadApplicationMessages(applicationSelect.value).catch(error=>showToast("Ошибка чата",error.message));
    applicationSelect.addEventListener("change",refresh);refresh();
    window.chatRefreshTimer=setInterval(refresh,5000);
  }
  const applicationChatForm=content.querySelector("#applicationChatForm");
  if(applicationChatForm)applicationChatForm.addEventListener("submit",async event=>{
    event.preventDefault();
    if(!chatFilesWithinLimit(applicationChatForm))return;
    const applicationId=content.querySelector("#chatApplicationSelect").value;
    try{
      await api(`/api/chat/applications/${applicationId}/messages`,{method:"POST",body:new FormData(applicationChatForm)});
      applicationChatForm.reset();showSelectedFiles(applicationChatForm.querySelector('input[type="file"]'),content.querySelector("#applicationChatSelectedFiles"));await loadApplicationMessages(applicationId);
    }catch(error){showToast("Сообщение не отправлено",error.message)}
  });
  const applicationFiles=applicationChatForm?.querySelector('input[type="file"]');
  if(applicationFiles)applicationFiles.addEventListener("change",()=>showSelectedFiles(applicationFiles,content.querySelector("#applicationChatSelectedFiles")));
  const supportBotForm=content.querySelector("#supportBotForm");
  if(supportBotForm)supportBotForm.addEventListener("submit",async event=>{
    event.preventDefault();
    if(!chatFilesWithinLimit(supportBotForm))return;
    try{
      await api("/api/support/chat/messages",{method:"POST",body:new FormData(supportBotForm)});
      supportBotForm.reset();showSelectedFiles(supportBotForm.querySelector('input[type="file"]'),content.querySelector("#supportBotSelectedFiles"));await loadSupportBotMessages();
    }catch(error){showToast("Сообщение не отправлено",error.message)}
  });
  const supportFiles=supportBotForm?.querySelector('input[type="file"]');
  if(supportFiles)supportFiles.addEventListener("change",()=>showSelectedFiles(supportFiles,content.querySelector("#supportBotSelectedFiles")));
  content.querySelectorAll(".support-prompt").forEach(button=>button.addEventListener("click",()=>{
    const textarea=content.querySelector('#supportBotForm [name="body"]');
    textarea.value=button.dataset.prompt;textarea.focus();
  }));
  if(content.querySelector("#supportBotMessages")){
    const refresh=()=>loadSupportBotMessages().catch(error=>showToast("Ошибка техподдержки",error.message));
    refresh();window.chatRefreshTimer=setInterval(refresh,5000);
  }
}

const loginModal=document.getElementById("loginModal");
function openLogin(){loginModal.classList.add("open");loginModal.setAttribute("aria-hidden","false")}
function setUserInterface(user){
  currentUser=user;
  document.getElementById("profileName").textContent=user.name;
  document.getElementById("profileRole").textContent=user.role==="customer"?"Заказчик":user.role==="executor"?"Исполнитель":"Администратор";
}
document.getElementById("loginForm").addEventListener("submit",async e=>{
  e.preventDefault();const form=new FormData(e.target);
  try{
    const personType=form.get("personType"),login=form.get("login");
    if(!login)throw new Error("Введите ИИН или БИН");
    const challengeData=await createEdSChallenge(login,personType);
    const signature=await signWithRealEDS(challengeData.challenge);
    const data=await api("/api/eds/login",{method:"POST",body:JSON.stringify({login,personType,challenge:challengeData.challenge,signature})});
    token=data.token;sessionStorage.setItem("ncis_token",token);setUserInterface(data.user);
    loginModal.classList.remove("open");loginModal.setAttribute("aria-hidden","true");render("dashboard");
  }catch(error){showToast("Доступ запрещён",error.message)}
});

document.querySelectorAll(".nav-item").forEach(b=>b.addEventListener("click",()=>{render(b.dataset.view);document.getElementById("sidebar").classList.remove("open")}));
document.getElementById("menuBtn").addEventListener("click",()=>document.getElementById("sidebar").classList.toggle("open"));
const applicationModal=document.getElementById("applicationModal");
async function openApplicationModal(){
  const [customers,executors]=await Promise.all([api("/api/customers"),api("/api/executors")]);
  const customer=document.querySelector('[name="customer"]'),executor=document.querySelector('[name="executor"]');
  customer.innerHTML='<option value="">Выберите заказчика</option>'+customers.map(x=>`<option value="${x.id}">${x.name}</option>`).join("");
  executor.innerHTML='<option value="">Выберите исполнителя</option>'+executors.map(x=>`<option value="${x.id}">${x.name}</option>`).join("");
  applicationModal.classList.add("open");
}
document.getElementById("newApplicationBtn").addEventListener("click",openApplicationModal);
document.querySelectorAll("[data-close]").forEach(b=>b.addEventListener("click",()=>{document.getElementById(b.dataset.close).classList.remove("open")}));
document.getElementById("applicationForm").addEventListener("submit",async e=>{
  e.preventDefault();const form=new FormData(e.target);
  try{
    await api("/api/applications",{method:"POST",body:JSON.stringify({object:form.get("object"),customerId:Number(form.get("customer")),executorId:Number(form.get("executor")),type:form.get("type")})});
    applicationModal.classList.remove("open");e.target.reset();showToast("Заявка создана","Уникальный номер присвоен автоматически");render("applications");
  }catch(error){showToast("Ошибка",error.message)}
});
function openEntityModal(type){
  const isCustomer=type==="customers";
  const name=prompt(isCustomer?"Название заказчика":"Название исполнителя");if(!name)return;
  const extra=prompt(isCustomer?"БИН":"Номер лицензии");if(!extra)return;
  api(isCustomer?"/api/customers":"/api/executors",{method:"POST",body:JSON.stringify(isCustomer?{name,bin:extra}:{name,license:extra})}).then(()=>{showToast("Организация добавлена","Реестр обновлён");render(type)}).catch(e=>showToast("Ошибка",e.message));
}
function openDocumentModal(){
  const input=document.createElement("input");input.type="file";input.multiple=true;
  input.onchange=async()=>{
    if(!input.files.length)return;
    const fd=new FormData();fd.append("type","Договор / АВР / заключение");
    [...input.files].forEach(f=>fd.append("files",f));
    try{await api("/api/documents",{method:"POST",body:fd,headers:{}});showToast("Документы загружены","Файлы сохранены с контрольными суммами");render("documents")}catch(e){showToast("Ошибка",e.message)}
  };input.click();
}
document.getElementById("notificationBtn").addEventListener("click",()=>showToast("Уведомления","Изменения доступны в журнале действий"));
document.getElementById("globalSearch").addEventListener("keydown",async e=>{
  if(e.key==="Enter"){
    try{const results=await api(`/api/search?q=${encodeURIComponent(e.target.value)}`);showToast("Результаты поиска",`Найдено записей: ${results.length}`);if(results.length)render("applications")}catch(error){showToast("Поиск недоступен",error.message)}
  }
});

if(token){api("/api/me").then(data=>{setUserInterface(data.user);loginModal.classList.remove("open");render(data.user.role==="support"?"support":"dashboard")}).catch(openLogin)}else openLogin();
