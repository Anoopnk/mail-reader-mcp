-- mail-reader-mcp: the only AppleScript this project ever runs.
-- The build puts this text into the helper's executable (it is not loaded from a file at run time).
-- The helper calls these handlers by name and passes values as parameters; no script text is built at runtime.
-- Every handler reads from Mail. Two exceptions: save_attachment (Mail writes one file) and check_mail.
-- There is no handler that sends, deletes, moves, flags or marks mail, or changes accounts or mailboxes.

property onMyMac : "On My Mac"

-- Mail addresses an account by name. Two accounts with one name cannot be told apart, so neither is read
-- (an allowed name must never reach a second account that happens to carry it).
on require_one_account(acct)
	tell application id "com.apple.mail"
		if (count of (accounts whose name is acct)) is not 1 then error number -1728
	end tell
end require_one_account

on mailboxes_of(acct)
	if acct is not my onMyMac then my require_one_account(acct)
	tell application id "com.apple.mail"
		if acct is my onMyMac then
			return (get mailboxes)
		else
			return (get mailboxes of account acct)
		end if
	end tell
end mailboxes_of

on mbox_ref(acct, mbox)
	if acct is not my onMyMac then my require_one_account(acct)
	tell application id "com.apple.mail"
		if acct is my onMyMac then
			return mailbox mbox
		else
			return mailbox mbox of account acct
		end if
	end tell
end mbox_ref

on msg_ref(acct, mbox, msgId)
	set mb to my mbox_ref(acct, mbox)
	tell application id "com.apple.mail"
		return (first message of mb whose id is msgId)
	end tell
end msg_ref

on rows_for(ms)
	set rows to {}
	tell application id "com.apple.mail"
		repeat with m in ms
			try
				set end of rows to {id of m, subject of m, sender of m, date received of m, message size of m, read status of m}
			end try
		end repeat
	end tell
	return rows
end rows_for

-- {{name, type, enabled}, ...}
on list_accounts()
	set out to {}
	tell application id "com.apple.mail"
		repeat with a in (get accounts)
			set t to "unknown"
			try
				set t to (account type of a) as text
			end try
			set end of out to {name of a, t, enabled of a}
		end repeat
	end tell
	return out
end list_accounts

-- {{name, message count, unread count}, ...}
on list_mailboxes(acct)
	set out to {}
	set mbs to my mailboxes_of(acct)
	tell application id "com.apple.mail"
		repeat with mb in mbs
			set n to -1
			set u to -1
			try
				set n to count of messages of mb
				set u to unread count of mb
			end try
			set end of out to {name of mb, n, u}
		end repeat
	end tell
	return out
end list_mailboxes

-- {total, rows}; rows in Mail's own order for the mailbox
on list_messages(acct, mbox, skipN, maxN)
	set mb to my mbox_ref(acct, mbox)
	tell application id "com.apple.mail"
		set total to count of messages of mb
		if skipN ≥ total then return {total, {}}
		set a to skipN + 1
		set b to skipN + maxN
		if b > total then set b to total
		set ms to (messages a thru b of mb)
	end tell
	return {total, my rows_for(ms)}
end list_messages

-- {match count, rows}; field is "subject" or "sender"
on search_messages(acct, mbox, fieldName, needle, maxN)
	set mb to my mbox_ref(acct, mbox)
	with timeout of 240 seconds
		tell application id "com.apple.mail"
			if fieldName is "subject" then
				set ms to (messages of mb whose subject contains needle)
			else
				set ms to (messages of mb whose sender contains needle)
			end if
		end tell
	end timeout
	set n to count of ms
	if n > maxN then set ms to items 1 thru maxN of ms
	return {n, my rows_for(ms)}
end search_messages

-- {account, mailbox} of the first mailbox that holds the message, or {}.
-- Bounded: 30 seconds per mailbox, 120 seconds in all; a timeout is reported as one (-1712), never as "not found".
on locate(msgId, accts)
	set startedAt to current date
	repeat with acctItem in accts
		set acct to contents of acctItem
		set mbs to {}
		try
			set mbs to my mailboxes_of(acct)
		on error number n
			if n is -1712 then error number -1712
		end try
		repeat with mb in mbs
			if ((current date) - startedAt) > 120 then error number -1712
			try
				with timeout of 30 seconds
					tell application id "com.apple.mail"
						if (count of (messages of mb whose id is msgId)) > 0 then return {acct, name of mb}
					end tell
				end timeout
			on error number n
				if n is -1712 then error number -1712
			end try
		end repeat
	end repeat
	return {}
end locate

-- {subject, content as Mail renders it}: what the helper looks at to withhold security mails
on get_gate(acct, mbox, msgId)
	set m to my msg_ref(acct, mbox, msgId)
	with timeout of 300 seconds
		tell application id "com.apple.mail"
			set s to subject of m
			set c to ""
			try
				set c to content of m
			end try
			return {s, c}
		end tell
	end timeout
end get_gate

-- {"ok", size, source} | {"too_large", size} | {"no_source", size}
on get_source(acct, mbox, msgId, maxBytes)
	set m to my msg_ref(acct, mbox, msgId)
	with timeout of 300 seconds
		tell application id "com.apple.mail"
			set sz to message size of m
			if sz > maxBytes then return {"too_large", sz}
			set src to missing value
			try
				set src to source of m
			end try
			if src is missing value then return {"no_source", sz}
			return {"ok", sz, src}
		end tell
	end timeout
end get_source

-- {all headers, content as Mail renders it}
on get_fallback(acct, mbox, msgId)
	set m to my msg_ref(acct, mbox, msgId)
	with timeout of 300 seconds
		tell application id "com.apple.mail"
			set h to ""
			set c to ""
			try
				set h to all headers of m
			end try
			try
				set c to content of m
			end try
			return {h, c}
		end tell
	end timeout
end get_fallback

-- {{name, MIME type, approximate size, downloaded}, ...}
on list_attachments(acct, mbox, msgId)
	set m to my msg_ref(acct, mbox, msgId)
	set out to {}
	tell application id "com.apple.mail"
		repeat with att in (get mail attachments of m)
			set t to ""
			set sz to -1
			set dl to false
			try
				set t to MIME type of att
			end try
			try
				set sz to file size of att
			end try
			try
				set dl to downloaded of att
			end try
			set end of out to {name of att, t, sz, dl}
		end repeat
	end tell
	return out
end list_attachments

-- {"saved"} | {"attachment_not_found"}. attIndex is the 1-based position in Mail's attachment list;
-- the name must be the expected one, so a changed message cannot hand out a different file.
on save_attachment(acct, mbox, msgId, attIndex, attName, posixPath)
	set m to my msg_ref(acct, mbox, msgId)
	set target to POSIX file posixPath
	with timeout of 300 seconds
		tell application id "com.apple.mail"
			set atts to (get mail attachments of m)
			if attIndex < 1 or attIndex > (count of atts) then return {"attachment_not_found"}
			set att to item attIndex of atts
			set actualName to name of att
			considering case
				if actualName is not attName then return {"attachment_not_found"}
			end considering
			save att in target
		end tell
	end timeout
	return {"saved"}
end save_attachment

-- One account at a time; the helper never asks for "all accounts".
on check_mail(acct)
	my require_one_account(acct)
	tell application id "com.apple.mail"
		check for new mail for account acct
	end tell
	return {"started"}
end check_mail
