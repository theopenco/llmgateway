-- Why was this account blocked? Staff only: returns internal block notes.
-- Bind the member's email as $1. Run inside BEGIN READ ONLY.
-- One row per block of an organization the member belongs to or that
-- deactivated the member, newest first, then the organizations' staff notes.

select
	u.email,
	u.status as user_status,
	-- Free text here is shown to the customer as the standard reason.
	u.block_reason as stored_block_reason,
	o.id as organization_id,
	o.name as organization_name,
	o.status as organization_status,
	b.created_at as blocked_at,
	b.category,
	b.internal_comment,
	b.source,
	u.id = any(b.deactivated_user_ids) as deactivated_this_member,
	b.unblocked_at,
	b.unblock_comment
from "user" u
join organization_block b
	on u.id = any(b.deactivated_user_ids)
	or b.organization_id in (
		select uo.organization_id
		from user_organization uo
		where uo.user_id = u.id
	)
join organization o on o.id = b.organization_id
where lower(u.email) = lower(trim($1))
order by b.created_at desc;

-- Staff notes on the member's organizations (automatic flags included).

select
	o.id as organization_id,
	o.name as organization_name,
	n.created_at,
	n.category,
	n.body
from "user" u
join user_organization uo on uo.user_id = u.id
join organization o on o.id = uo.organization_id
join organization_note n on n.organization_id = o.id
where lower(u.email) = lower(trim($1))
order by n.created_at desc;
