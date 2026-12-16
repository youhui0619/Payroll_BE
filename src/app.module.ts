import { Module } from '@nestjs/common';
import { AppService } from './app.service';
import { DatabaseModule } from './database.module';
import { AuthModule } from './auth/auth.module';
import { AccessModule } from './auth/access.service';
import { OrganizationModule } from './organization/organization.module';
import { EmployeesModule } from './employees/employees.module';
import { WorkforceModule } from './workforce/workforce.module';
import { AttendanceModule } from './attendance/attendance.module';
import { LeaveModule } from './leave/leave.module';
import { ClaimsModule } from './claims/claims.module';
import { HealthController } from './health.controller';
import { FilesModule } from './files/files.module';
import { RulesModule } from './payroll/rules.module';
import { ReportsModule } from './reports/reports.module';
import { PayrollModule } from './payroll/payroll.module';
import { MembershipsModule } from './auth/memberships.module';
import { SettingsModule } from './settings/settings.module';
import { OvertimeModule } from './overtime/overtime.module';
import { CommissionModule } from './commission/commission.module';
import { NotificationsModule } from './notifications/notifications.module';

@Module({
  imports: [
    DatabaseModule,
    AccessModule,
    AuthModule,
    OrganizationModule,
    EmployeesModule,
    WorkforceModule,
    AttendanceModule,
    LeaveModule,
    ClaimsModule,
    FilesModule,
    RulesModule,
    ReportsModule,
    PayrollModule,
    MembershipsModule,
    SettingsModule,
    OvertimeModule,
    CommissionModule,
    NotificationsModule,
  ],
  controllers: [HealthController],
  providers: [AppService],
})
export class AppModule {}
