import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
import { randomUUID, randomBytes, pbkdf2Sync } from 'node:crypto';
import { mkdtemp, rm } from 'node:fs/promises';
import { fileURLToPath } from 'node:url';
import { spawn } from 'node:child_process';
import { createServer } from 'node:net';
import { request as rawRequest } from 'node:http';
import { createMaintenanceGateway } from './maintenance-gateway.mjs';
const root=fileURLToPath(new URL('..',import.meta.url));
const require=createRequire(root+'/package.json');
const pg=require('pg');
const {drizzle}=require('drizzle-orm/node-postgres');
const {migrate}=require('drizzle-orm/node-postgres/migrator');
assert.ok(process.env.DATABASE_URL, 'Set DATABASE_URL to local PostgreSQL; this script creates its own disposable database.');
const original=new URL(process.env.DATABASE_URL);
assert.ok(['localhost','127.0.0.1','::1','[::1]'].includes(original.hostname),'Only loopback PostgreSQL allowed');
const name='personnel_audit_http_'+randomUUID().replaceAll('-','');
assert.match(name,/^personnel_audit_http_[0-9a-f]{32}$/);
const url=new URL(original);url.pathname='/'+name;
const control=new pg.Pool({connectionString:original.href,ssl:false,max:1,connectionTimeoutMillis:5000});
let created=false,pool,child,serverExited,runtimeDirectory,gateway;
const results=[];
const check=(label,data)=>{results.push({check:label,...data});console.log(JSON.stringify(results.at(-1)));};
const sleep=ms=>new Promise(resolve=>setTimeout(resolve,ms));
try {
  assert.equal((await control.query('SELECT rolcreatedb OR rolsuper AS allowed FROM pg_roles WHERE rolname=current_user')).rows[0].allowed,true);
  await control.query(`CREATE DATABASE "${name}"`);created=true;
  pool=new pg.Pool({connectionString:url.href,ssl:false,max:3,connectionTimeoutMillis:5000});
  assert.equal((await pool.query('SELECT current_database() AS name')).rows[0].name,name);
  await migrate(drizzle(pool),{migrationsFolder:root+'/drizzle-postgres'});
  const siteIds=(await pool.query("INSERT INTO sites(name,code) VALUES('Synthetic HTTP Project A','http-a'),('Synthetic HTTP Project B','http-b') RETURNING id")).rows.map(r=>r.id);
  const users=[];
  for(const [role,email] of [['engineer','http-engineer@invalid.test'],['foreman','http-foreman@invalid.test']]){
    const password='Synthetic-'+randomUUID(),salt=randomBytes(16),iterations=600000;
    const hash=pbkdf2Sync(password,salt,iterations,32,'sha256').toString('base64');
    const user=(await pool.query("INSERT INTO app_users(full_name,email,role,assigned_site_id,password_hash,password_salt,password_iterations,activated_at) VALUES($1,$2,$3,$4,$5,$6,$7,CURRENT_TIMESTAMP) RETURNING id",['Synthetic '+role,email,role,siteIds[0],hash,salt.toString('base64'),iterations])).rows[0];
    await pool.query('INSERT INTO user_project_access(user_id,all_projects,can_view_pending_reports) VALUES($1,0,1)',[user.id]);
    await pool.query('INSERT INTO user_project_access_sites(user_id,site_id) VALUES($1,$2)',[user.id,siteIds[0]]);
    users.push({...user,role,email,password});
  }
  const employees=[],equipment=[];
  for(const [index,siteId] of siteIds.entries()){
    const employee=(await pool.query("INSERT INTO employees(full_name,employment_type,department,position,source,availability_status) VALUES($1,'ОПР','QA','Worker','manual','on_site') RETURNING id",['Synthetic worker '+index])).rows[0].id;
    employees.push(employee);
    await pool.query("INSERT INTO employee_project_assignments(employee_id,site_id,start_date) VALUES($1,$2,'2026-01-01')",[employee,siteId]);
    await pool.query("INSERT INTO timesheet_marks(site_id,employee_id,work_date,hours,created_by) VALUES($1,$2,'2026-11-17',$3,'Synthetic QA')",[siteId,employee,8-index]);
    const unit=(await pool.query("INSERT INTO equipment_units(site_id,identity_key,organization,equipment_type,brand,model,registration_number) VALUES($1,$2,'QA','Crane','QA','Model',$2) RETURNING id",[siteId,'http-unit-'+index])).rows[0].id;
    equipment.push(unit);
    await pool.query('INSERT INTO equipment_project_assignments(equipment_id,site_id) VALUES($1,$2)',[unit,siteId]);
    await pool.query("INSERT INTO equipment_timesheet_marks(site_id,equipment_id,work_date,productive_hours,downtime_hours,created_by) VALUES($1,$2,'2026-11-17',$3,0,'Synthetic QA')",[siteId,unit,8-index]);
  }
  const reserve=createServer();
  await new Promise((resolve,reject)=>{reserve.once('error',reject);reserve.listen(0,'127.0.0.1',resolve);});
  const port=reserve.address().port;assert.notEqual(port,3000);
  await new Promise(resolve=>reserve.close(resolve));
  const backendOrigin='http://127.0.0.1:'+port;
  runtimeDirectory=await mkdtemp('/private/tmp/personnel-http-runtime-');
  gateway=createMaintenanceGateway({upstream:backendOrigin,stateFile:runtimeDirectory+'/maintenance.json',html:'Maintenance',initialPhase:'starting'});
  const gatewayPorts=await gateway.listen({host:'127.0.0.1',port:0,controlPort:0});
  const origin='http://127.0.0.1:'+gatewayPorts.address.port;
  const env={PATH:process.env.PATH,TMPDIR:process.env.TMPDIR??'/private/tmp',NODE_ENV:'production',DATABASE_URL:url.href,DATABASE_SSL:'disable',DATABASE_POOL_SIZE:'3',DATABASE_RUNTIME_BOOTSTRAP:'false',BITRIX24_SYNC_ENABLED:'false',MAIL_PROVIDER:'',HOST:'127.0.0.1',PORT:String(port),APP_ORIGIN:origin,PUBLIC_APP_ORIGIN:origin};
  assert.ok(!Object.keys(env).some(k=>/SMTP|WEBHOOK|RESEND|POSTBOX/.test(k)));
  child=spawn(process.execPath,[root+'/dist/standalone/server.js'],{cwd:runtimeDirectory,env,stdio:'ignore'});
  serverExited=new Promise(resolve=>{child.once('exit',(code,signal)=>resolve({code,signal}));child.once('error',error=>resolve({error:error.message}));});
  const started=Date.now();let health;
  while(Date.now()-started<30000){
    if(child.exitCode!==null) throw Error('Isolated server exited before readiness');
    try {health=await fetch(backendOrigin+'/api/health',{signal:AbortSignal.timeout(1200)});if(health.status===200){await health.arrayBuffer();break;}await health.arrayBuffer();}catch{ /* Readiness is retried until the startup deadline. */ }
    await sleep(200);
  }
  assert.equal(health?.status,200,'Isolated standalone server did not become healthy');
  gateway.setPhase('ready');
  check('isolated production gateway and standalone ready',{status:200,migrations:(await pool.query('SELECT count(*)::int AS n FROM drizzle.__drizzle_migrations')).rows[0].n,projects:2,users:2,externalIntegrationsConfigured:false});
  const request=async(path,{cookie,body,method='GET',extraHeaders={}}={})=>{
    const headers={Origin:origin};if(cookie)headers.Cookie=cookie;if(body!==undefined)headers['Content-Type']='application/json';
    Object.assign(headers,extraHeaders); for(const key of Object.keys(headers)) if(headers[key]===null) delete headers[key];
    const response=await fetch(origin+path,{method,headers,body:body===undefined?undefined:JSON.stringify(body),signal:AbortSignal.timeout(10000)});
    let json;const text=await response.text();try{json=JSON.parse(text);}catch{throw Error('Expected JSON from '+path+'; status '+response.status+'; type '+response.headers.get('content-type')+'; encoding '+response.headers.get('content-encoding')+'; length '+text.length+'; prefix '+JSON.stringify(text.slice(0,12)));}
    return {status:response.status,body:json,sessionHeader:response.headers.get('set-cookie')};
  };
  const timesheet=i=>`/api/timesheet?siteId=${siteIds[i]}&month=2026-11`;
  const equipmentSheet=i=>`/api/equipment?siteId=${siteIds[i]}&date=2026-11-17&month=2026-11&scope=project&view=timesheet&section=month`;
  const reports=i=>`/api/personnel-report?siteId=${siteIds[i]}&from=2026-11-01&to=2026-11-30`;
  for(const [label,path] of [['personnel timesheet',timesheet(0)],['equipment timesheet',equipmentSheet(0)],['personnel reports',reports(0)]]){const r=await request(path);assert.equal(r.status,401);check('anonymous denied: '+label,{status:r.status});}
  const anonymous=await request('/api/auth/status');assert.equal(anonymous.body.authenticated,false);assert.equal(anonymous.body.bootstrapRequired,false);check('anonymous auth status',{status:anonymous.status,authenticated:false,bootstrapRequired:false});
  const login=async user=>{
    const r=await request('/api/auth/login',{method:'POST',body:{email:user.email,password:user.password}});
    assert.equal(r.status,200);assert.equal(r.body.ok,true);assert.match(r.sessionHeader,/^personnel_session=/);assert.match(r.sessionHeader,/HttpOnly/);assert.match(r.sessionHeader,/SameSite=Lax/);assert.match(r.sessionHeader,/; Secure(?:;|$)/);
    const cookie=r.sessionHeader.split(';')[0];
    const status=await request('/api/auth/status',{cookie});assert.equal(status.status,200);assert.equal(status.body.authenticated,true);assert.equal(status.body.user.id,user.id);assert.equal(status.body.user.role,user.role);assert.deepEqual(status.body.user.projectAccess,{mode:'selected',siteIds:[siteIds[0]]});
    check(user.role+' actual login and session',{login:r.status,status:status.status,authenticated:true,projectScope:'A only',httpOnly:true,secure:true,sameSite:'Lax'});return cookie;
  };
  const engineer=await login(users[0]);
  for(const [label,path] of [['personnel timesheet',timesheet(0)],['equipment timesheet',equipmentSheet(0)],['personnel reports',reports(0)]]){const r=await request(path,{cookie:engineer});assert.equal(r.status,200,JSON.stringify(r.body));if(label==='personnel timesheet'){assert.ok(r.body.employees.some(e=>e.id===employees[0]));assert.ok(!r.body.employees.some(e=>e.id===employees[1]));}if(label==='equipment timesheet'){assert.ok(r.body.units.some(e=>e.id===equipment[0]));assert.ok(!r.body.units.some(e=>e.id===equipment[1]));}check('engineer allowed project A: '+label,{status:r.status});}
  for(const [label,path] of [['personnel timesheet',timesheet(1)],['equipment timesheet',equipmentSheet(1)],['personnel reports',reports(1)]]){const r=await request(path,{cookie:engineer});assert.equal(r.status,403);check('engineer denied project B: '+label,{status:r.status});}
  const writePersonnel=(i,cookie)=>request('/api/timesheet',{method:'POST',cookie,body:{siteId:siteIds[i],employeeId:employees[i],workDate:'2026-11-18',value:'9',expectedRevision:null}});
  const writeEquipment=(i,cookie)=>request('/api/equipment',{method:'POST',cookie,body:{action:'save-timesheet-mark',siteId:siteIds[i],equipmentId:equipment[i],workDate:'2026-11-18',productiveHours:9,downtimeHours:0,expectedRevision:null}});
  for(const [label,write] of [['personnel',writePersonnel],['equipment',writeEquipment]]){const ok=await write(0,engineer);assert.equal(ok.status,200,JSON.stringify(ok.body));const denied=await write(1,engineer);assert.equal(denied.status,403);check('engineer write '+label,{projectA:ok.status,projectB:denied.status});}
  const interruptedBody=JSON.stringify({siteId:siteIds[0],employeeId:employees[0],workDate:'2026-11-19',value:'10',expectedRevision:null});
  const admitted=new Promise(resolve=>gateway.server.once('request',resolve));
  const interrupted=rawRequest(origin+'/api/timesheet',{method:'POST',headers:{Origin:origin,Cookie:engineer,'Content-Type':'application/json','Content-Length':Buffer.byteLength(interruptedBody)}});
  interrupted.on('error',()=>{});
  interrupted.write(interruptedBody.slice(0,-1));
  await admitted;
  interrupted.destroy();
  const drainStarted=Date.now();
  while(gateway.snapshot().inFlightRequests&&Date.now()-drainStarted<3000)await sleep(10);
  assert.equal(gateway.snapshot().inFlightRequests,0);
  assert.equal(gateway.snapshot().uncertainWrites,0);
  assert.equal((await pool.query("SELECT count(*)::int AS n FROM timesheet_marks WHERE work_date='2026-11-19'")).rows[0].n,0);
  check('interrupted timesheet upload neither writes data nor blocks later deploy',{storedMarks:0,uncertainWrites:0,activeRequests:0});
  for (const extraHeaders of [{Origin:'https://foreign.invalid'}, {Origin:null,'Sec-Fetch-Site':'cross-site'}, {Origin:null,'Sec-Fetch-Site':'same-site'}]) {
    const denied=await request('/api/timesheet',{method:'POST',cookie:engineer,extraHeaders,body:{siteId:siteIds[0],employeeId:employees[0],workDate:'2026-11-18',value:'22'}});
    assert.equal(denied.status,403);assert.equal(denied.body.code,'INVALID_ORIGIN');
  }
  check('CSRF foreign and missing-origin browser mutations rejected',{cases:3,status:403});
  const malformed=await request('/api/auth/status',{cookie:'personnel_session=%ZZ'});assert.equal(malformed.status,200);assert.equal(malformed.body.authenticated,false);
  check('malformed session cookie rejected without server error',{status:200,authenticated:false});
  const oversized=await request('/api/auth/login',{method:'POST',body:{email:'bounded@invalid.test',password:'x'.repeat(9000)}});assert.equal(oversized.status,413);
  const wrongType=await request('/api/auth/login',{method:'POST',body:{email:'bounded@invalid.test',password:'synthetic-password'},extraHeaders:{'Content-Type':'text/plain'}});assert.equal(wrongType.status,415);
  check('authentication request size and content type limits',{oversized:413,wrongContentType:415});
  const attempts=await Promise.all(Array.from({length:8},(_,i)=>request('/api/auth/login',{method:'POST',body:{email:'atomic-limit@invalid.test',password:'synthetic-invalid-password'},extraHeaders:{'X-Forwarded-For':`192.0.2.${i+1}`,'CF-Connecting-IP':`198.51.100.${i+1}`}})));
  assert.equal(attempts.filter(r=>r.status===401).length,5);assert.equal(attempts.filter(r=>r.status===429).length,3);
  assert.ok(attempts.filter(r=>r.status===401).every(r=>r.body.error==='Неверный email или пароль.'));
  check('actual concurrent HTTP login budget cannot be bypassed with spoofed IP headers',{attempts:8,verified:5,limited:3});
  const foreman=await login(users[1]);
  const foremanStatus=await request('/api/auth/status',{cookie:foreman});assert.equal(foremanStatus.body.user.permissions.workers_timesheet.view,false);assert.equal(foremanStatus.body.user.permissions.equipment_timesheet.view,false);
  const ownReports=await request(reports(0),{cookie:foreman});assert.equal(ownReports.status,200);check('foreman report access retained',{status:ownReports.status});
  for(const [label,path,write] of [['personnel',timesheet(0),writePersonnel],['equipment',equipmentSheet(0),writeEquipment]]){const read=await request(path,{cookie:foreman});assert.equal(read.status,403);const denied=await write(0,foreman);assert.equal(denied.status,403);check('foreman no-timesheet permission direct API denial: '+label,{read:read.status,write:denied.status});}
  const personnelMarks=(await pool.query("SELECT site_id,hours FROM timesheet_marks WHERE work_date='2026-11-18' ORDER BY site_id")).rows;
  const equipmentMarks=(await pool.query("SELECT site_id,productive_hours FROM equipment_timesheet_marks WHERE work_date='2026-11-18' ORDER BY site_id")).rows;
  assert.deepEqual(personnelMarks,[{site_id:siteIds[0],hours:9}]);assert.deepEqual(equipmentMarks,[{site_id:siteIds[0],productive_hours:9}]);
  check('denied writes leave no foreign or overwritten marks',{personnelRows:1,equipmentRows:1,allowedHours:9});
  await pool.query('DELETE FROM user_project_access_sites WHERE user_id=$1',[users[0].id]);
  const revokedAccess=await request(timesheet(0),{cookie:engineer});assert.equal(revokedAccess.status,403);check('project grant revoked during existing session',{status:revokedAccess.status});
  for(const [user,cookie] of [[users[0],engineer],[users[1],foreman]]){
    const logout=await request('/api/auth/logout',{method:'POST',cookie,body:{}});assert.equal(logout.status,200);assert.match(logout.sessionHeader,/Max-Age=0/);
    const oldSession=await request('/api/auth/status',{cookie});assert.equal(oldSession.body.authenticated,false);assert.equal(oldSession.sessionHeader,null);
    const oldRead=await request(reports(0),{cookie});assert.equal(oldRead.status,401);
    const revoked=(await pool.query('SELECT count(*)::int AS n FROM user_sessions WHERE user_id=$1 AND revoked_at IS NOT NULL',[user.id])).rows[0].n;assert.equal(revoked,1);
    check(user.role+' logout revokes actual session',{logout:logout.status,oldCookieAuthenticated:false,oldCookieProtectedApi:oldRead.status,revokedDatabaseSessions:revoked});
  }
  console.log(JSON.stringify({result:'PASS',checks:results.length,realHTTP:true,realSessions:true,mockAuth:false,mockDatabase:false}));
}finally{
  if(gateway){gateway.destroyConnections();await gateway.close();}
  if(child&&child.exitCode===null){child.kill('SIGTERM');let exited=await Promise.race([serverExited,sleep(5000).then(()=>null)]);if(!exited){child.kill('SIGKILL');await serverExited;}}
  if(child) console.log('Cleanup: own standalone HTTP server stopped.');
  if(pool)await pool.end();
  if(created){await control.query(`DROP DATABASE "${name}" WITH (FORCE)`);console.log('Cleanup: own HTTP audit disposable database removed.');}
  await control.end();
  if(runtimeDirectory)await rm(runtimeDirectory,{recursive:true,force:true});

}
