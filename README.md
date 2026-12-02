# Ticket Channel cho Claude Code

Một broker Python giữ ticket trong SQLite. Phiên A giao việc cho B hoặc C. Mỗi phiên Claude Code khởi chạy một MCP server cục bộ làm watcher. Watcher mở WebSocket tới broker và đẩy thông báo vào phiên qua Claude Code Channels. Khi B/C báo xong hoặc báo lỗi, A nhận thông báo qua cùng đường. Chờ socket không gọi model. Mỗi lần Claude xử lý ticket vẫn dùng phương thức đăng nhập và hạn mức của chính phiên đó.

## Chạy thử trên Linux

Cần Python 3.10+, Claude Code có hỗ trợ Channels và một project đã được bạn cấp quyền. Ví dụ dưới đây dùng Bash. Thực hiện bước đầu từ thư mục vừa giải nén.

```bash
python3 -m venv .venv
.venv/bin/python -m pip install -r requirements.txt
.venv/bin/python smoke_test.py

# Chỉ chạy init lần đầu. Broker giữ cả ba khóa trong thư mục riêng.
.venv/bin/python broker.py init --keys ~/.ticket-channel
.venv/bin/python broker.py serve --keys ~/.ticket-channel --db ~/.ticket-channel/tickets.sqlite3
```

Giữ terminal broker đang chạy. Trên server Linux, có thể chạy nó trong một phiên tmux. Broker mặc định lắng nghe tại 127.0.0.1:8765. Ba file A.token, B.token, C.token là khóa của ứng dụng này. Broker và watcher không cần Anthropic API key.

Trong terminal mới, đăng ký watcher từ **thư mục code mà Claude sẽ làm việc**. Thay đường dẫn ví dụ bằng thư mục đã giải nén thực tế. Scope mặc định là local theo project, nên nếu B hoặc C làm ở project khác thì đăng ký từ project của họ.

```bash
CHANNEL_DIR=/duong/dan/ticket-channel
claude mcp add --transport stdio ticket-channel -- "$CHANNEL_DIR/.venv/bin/python" "$CHANNEL_DIR/channel.py"
```

Mở ba terminal riêng trong project, mỗi terminal chạy đúng **một** dòng dưới đây. Mỗi phiên dùng đăng nhập Claude Code của người vận hành. Mỗi định danh chỉ có một watcher hoạt động tại một thời điểm.

```bash
TICKET_ACTOR=A claude --dangerously-load-development-channels server:ticket-channel
TICKET_ACTOR=B claude --dangerously-load-development-channels server:ticket-channel
TICKET_ACTOR=C claude --dangerously-load-development-channels server:ticket-channel
```

Đây là custom Channel dạng stdio dùng cờ thử nghiệm của Claude Code. Org phải bật Channels và cho phép chế độ này. Các quyền đọc file, sửa code và chạy lệnh vẫn do từng phiên Claude Code quyết định. Kiểm tra bằng cách giao một ticket thử từ A và xem B có nhận sự kiện `assigned` ở phiên đang mở.

**Ví dụ prompt cho A**

> Tạo ticket demo-schema giao B liệt kê các bảng được khai báo trong repo. Tạo ticket demo-tests giao C liệt kê các lệnh test được cấu hình. Hai task chỉ đọc. Khi có kết quả, tổng hợp trả lời tôi và xác nhận đã nhận kết quả từng ticket.

## Nếu A, B, C ở ba máy

Giữ broker và database trên máy A. Mỗi máy worker có bản code này, môi trường Python và đúng file khóa của mình. Ví dụ, B nhận riêng B.token qua SSH, đặt tại ~/.ticket-channel/B.token, cấp quyền 600 và tự đăng nhập Claude Code. Đăng ký watcher ở mỗi máy như trên. Mở tunnel trên B và C, mỗi máy chạy một lần (thay user và địa chỉ bằng máy A):

```bash
ssh -NT -o ExitOnForwardFailure=yes -L 127.0.0.1:8765:127.0.0.1:8765 user@may-A
```

Watcher dùng mặc định http://127.0.0.1:8765. Nếu đã có reverse proxy HTTPS hỗ trợ WebSocket, có thể cấu hình TICKET_BROKER=https://ten-mien-cua-ban. TICKET_TOKEN_FILE cho phép đặt riêng đường dẫn tới khóa của watcher. Lưu database trên đĩa cục bộ của broker. File kết quả lớn có thể đặt trong thư mục dùng chung và gửi đường dẫn trong kết quả ticket.

## Hợp đồng xử lý

| Công cụ | Phiên | Hành vi |
|---|---|---|
| assign_task | A | Giao id, worker, body. Gửi lại với cùng ID và nội dung trả về ticket hiện có. |
| get_task, list_tasks | A/B/C | A thấy mọi ticket. Mỗi worker chỉ thấy phần của mình. Danh sách hỗ trợ limit và offset. |
| claim_task | B/C | Chuyển queued thành running. Chỉ lần đầu trả claimed_now=true. |
| finish_task | B/C | Ghi trạng thái done hoặc failed và kết quả. Gửi lại cùng kết quả được chấp nhận. |
| ack_result | A | Đánh dấu A đã nhận kết quả, dừng nhắc khi kết nối lại. |

Sự kiện chỉ mang ID ticket và trạng thái. Worker đọc nội dung qua get_task. Ticket đã giao khi worker offline sẽ được đẩy khi worker trở lại. Sau khi kết nối lại, ticket đang chạy có thể sinh sự kiện recover. Worker kiểm tra tiến độ hoặc file đã tạo trước khi tiếp tục. Nếu chưa rõ thao tác có hoàn tất, cần xác minh trước khi chạy lại. Broker lưu kết quả cuối cùng và đẩy lại cho A khi A kết nối, cho tới khi A gọi ack_result. Không có cam kết chạy đúng một lần cho các tác dụng phụ bên ngoài broker.

Bản đầu chỉ dùng ba vai trò cố định, một tiến trình broker và một DB. Hệ thống không lưu đăng nhập Claude, không đo quota, không chuyển tài khoản khi hết hạn mức. Nếu nhiều worker sửa cùng repo, giao phạm vi file riêng hoặc cho mỗi worker một Git worktree.

## Tài liệu giao thức

- [Claude Code Channels](https://code.claude.com/docs/en/channels)
- [Channel contract và định dạng notification](https://code.claude.com/docs/en/channels-reference)
