"""准备工单系统对接用的账号、库位和状态。由 inventree-setup 容器在 InvenTree 环境里执行，可以重复执行。

权限：对接账号能看和改库存、新建备件和库位，用来把工单系统原有的库存搬过来；不能删除，也不是管理员。
库位名和状态名要与 server/src/inventory.ts 里的一致。
"""
import datetime
import os
import pathlib
import sys

import django

# 不能用 manage.py shell：InvenTree 把它当只读命令，会跳过建账号资料和分配权限的步骤
sys.path.insert(0, '/home/inventree/src/backend/InvenTree')
os.environ.setdefault('DJANGO_SETTINGS_MODULE', 'InvenTree.settings')
django.setup()

from common.models import InvenTreeCustomUserStateModel, InvenTreeSetting
from django.contrib.auth.models import Group, User
from django.contrib.contenttypes.models import ContentType
from django.db import transaction
from stock.models import StockItem, StockLocation
from users.models import ApiToken, UserProfile

TOKEN_FILE = pathlib.Path('/run/inventory/token')
ALL = ('view', 'add', 'change', 'delete')
RIGHTS = {
    'stock': ('view', 'add', 'change'),
    'stock_location': ('view', 'add'),
    'part': ('view', 'add'),
    'part_category': ('view', 'add'),
}


def allow(group, rights):
    for rule in group.rule_sets.all():
        for right in ALL:
            setattr(rule, f'can_{right}', right in rights.get(rule.name, ()))
        rule.save()


with transaction.atomic():
    # 只在第一次安装时改默认设置，之后以库管在网页上改的为准
    if not StockLocation.objects.filter(name='工单领用', parent=None).exists():
        InvenTreeSetting.set_setting('SERIAL_NUMBER_GLOBALLY_UNIQUE', True)  # SN 全库唯一，和工单系统一致
        InvenTreeSetting.set_setting('PART_TRACKABLE', True)  # 新备件默认按 SN 管理
        InvenTreeSetting.set_setting('PART_SALABLE', False)
        InvenTreeSetting.set_setting('INVENTREE_INSTANCE', '备件库管系统')
        InvenTreeSetting.set_setting('TRANSFERORDER_ENABLED', True)  # 仓库之间的调拨单
        InvenTreeSetting.set_setting('STOCKTAKE_ENABLE', True)  # 盘点报表
        InvenTreeSetting.set_setting('BUILDORDER_ENABLED', False)  # 生产和销售用不到，菜单里不显示
        InvenTreeSetting.set_setting('SALESORDER_ENABLED', False)
        StockLocation.objects.create(name='工单领用', description='工程师从工单系统领走的备件。由工单系统自动移入移出，不计入可用库存', exclude_from_stock=True)

    InvenTreeCustomUserStateModel.objects.get_or_create(
        reference_status='StockStatus', name='TICKET_RESERVED',
        defaults={'key': 110, 'logical_key': 10, 'label': '已分配给工单', 'color': 'warning', 'model': ContentType.objects.get_for_model(StockItem)},
    )

    # 给库管的人用的组：在网页的管理中心里建账号，勾上这个组就行
    keepers, created = Group.objects.get_or_create(name='库管')
    if created:
        allow(keepers, dict.fromkeys(('stock', 'stock_location', 'part', 'part_category', 'purchase_order', 'transfer_order'), ALL))

    group, _ = Group.objects.get_or_create(name='工单系统对接')
    allow(group, RIGHTS)
    user, created = User.objects.get_or_create(username='ops-ticket', defaults={'first_name': '工单系统'})
    if created:
        user.set_unusable_password()
        user.save()
    user.groups.set([group])

    # 网页不会用服务器的默认语言显示中文，要写在每个账号上
    UserProfile.objects.filter(language=None).update(language='zh_Hans')

# 令牌最长 365 天，剩不到 90 天就换新的
today = datetime.date.today()
old = TOKEN_FILE.read_text().strip() if TOKEN_FILE.exists() else ''
token = ApiToken.get_from_string(old) if old else None
if not token or token.revoked or token.expiry < today + datetime.timedelta(days=90):
    fresh = ApiToken.objects.create(user=user, name='ops-ticket-system', expiry=today + datetime.timedelta(days=364))
    part = TOKEN_FILE.with_suffix('.part')
    part.write_text(fresh.token)
    part.chmod(0o644)  # 只有工单系统的容器挂载了这个卷
    os.replace(part, TOKEN_FILE)
    ApiToken.objects.filter(user=user).exclude(pk=fresh.pk).update(revoked=True)
print('库管系统对接已准备好')
