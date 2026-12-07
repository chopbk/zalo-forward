export const USER_HELP = `Zalo Message Forward — lệnh chính

Setup:
1) /start — đăng ký (chờ admin duyệt)
2) /login — quét QR nick Zalo (nên nick phụ)
   /stop — tạm dừng login QR đang chờ quét
3) /zalochats · /zalogroups · /zalofriends (alias /groups /friends /chats)
4) /addrule ... — Zalo→Zalo
5) Telegram (mỗi tenant 1 forum) — xem trước group:
   /tgbind <forum_id> → /tgadmins <tg_user_id,...>
   /watch <id[,id2,...]>  — forward ALL tin → topic TG (alias /addtg … all)
   (hoặc trong forum: /useradd)
6) /rules — xem / sửa / bật / tắt / xóa

/addrule:
/addrule <id_nguồn> <id_đích,...> all
/addrule <id_nguồn> tg all

/watch · /addtg (cần đã /tgbind):
/watch <id_nguồn[,id2,...]>
/addtg <id_nguồn[,id2,...]> all
/addtg <id> keywords a,b   (sau khi xem ổn mới lọc)

Chi tiết: /help addrule · /help addtg · /help watch

Lệnh khác:
/status · /zalochats [user|group] · /zalogroups · /zalofriends
/tgstatus · /tgbind · /tgadmins · /tgunbind
/rules set <id> <đích,...> all
/rules on|off|del <id>
/keywords <id_luật> <từ_khóa,...>
/pause | /resume
/stop — dừng /login QR đang chờ
/logout
/whoami
/iamadmin <mật_khẩu>
/help

Lưu ý: automation Zalo không chính thức — rủi ro hạn chế nick.
Forward MVP hiện hỗ trợ nguồn **group**; /friends chỉ để lấy user id.`;

export const ADD_RULE_HELP = `Hướng dẫn /addrule — 1 lệnh duy nhất

Format:
/addrule <id_nguồn> <id_đích1,id_đích2,...> all
/addrule <id_nguồn> <id_đích1,id_đích2,...> keywords <kw1,kw2,...>
/addrule <id_nguồn> tg all
/addrule <id_nguồn> tg,9045… all

Tham số:
• id_nguồn — 1 group (lấy từ /groups)
• id_đích — group Zalo và/hoặc token tg (tạo topic forum)
• all — forward mọi tin text/ảnh/link
• keywords — chỉ tin chứa ≥1 từ khóa

Ví dụ Zalo→Zalo:
/addrule 9045123456789012345 9045987654321098765,9045111222333444555 all

Ví dụ Zalo→Telegram topic:
/addrule 9045123456789012345 tg all
(hoặc /addtg 9045123456789012345 all)

Sau khi tạo:
/rules — liệt kê
/tgstatus — kiểm tra Telegram
/rules set 3 tg,9045222 all
/rules off 3 | /rules on 3 | /rules del 3

Mẹo:
• 1 nguồn → nhiều đích khác rule: /addrule A B keywords ngô,đậu rồi /addrule A C keywords bạc
• Cùng nguồn + cùng dest B → /addrule lại sẽ sửa luật A→B (không tạo trùng)
• Nhiều đích cùng 1 rule: /addrule A B,C all
• /addtg thêm topic tg riêng (không đụng luật A→B / A→C)
• Tránh A→B và B→A (vòng lặp; bot cảnh báo)`;

export const ADMIN_HELP = `Lệnh admin:
/pending — chờ duyệt
/approve <id> — duyệt
/reject <id>
/users — danh sách user
/suspend <id> | /unsuspend <id>
/tenant <id> — chi tiết
/admins — danh sách admin (DB)
/revokeadmin <zalo_user_id> — gỡ admin DB

Thao tác thay user (proxy):
/as <tenant_id> <lệnh…>
  vd. /as 3 /tgbind -100…
  vd. /as 3 /tgadmins 111,222
  vd. /as 3 /status
  vd. /as 3 /login   (QR gửi về chat admin)
Hoặc tắt tắt:
/tgbind <tenant_id> <forum_id>
/tgadmins <tenant_id> <id1,id2>
/tgunbind <tenant_id>
/tgstatus <tenant_id>

/adminhelp — trợ giúp admin`;
